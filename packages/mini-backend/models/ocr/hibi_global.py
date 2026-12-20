"""Per-region script and language identification + routing for the opt-in Hibi Global OCR mode.

Separates script detection (OSD) from language identification (local calibrated
lexical/orthographic/n-gram detector), preserves ambiguity instead of forcing
English on short or numeric text, groups work by ``(engine, language)``, allows
at most one alternative engine swap per region, and prevents router recursion.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
import hashlib
import json
import logging
import re
import threading
from typing import ClassVar, Final, Literal
import unicodedata

import numpy as np
from PIL import Image

from core.cancellation import (
    ExecutionCancelledError,
    raise_if_cancelled,
)
from core.device import DeviceInfo, get_device_info, is_low_vram_gpu, release_gpu_memory
from core.languages import normalize_language_code
from core.models_store import model_is_installed, resolve_model_dir
from core.runtime_errors import (
    is_gpu_runtime_fallback_error,
    is_insufficient_memory_error,
)
from models.errors import (
    GpuOutOfMemoryError,
    MissingDependencyError,
    ModelNotInstalledError,
)
from models.execution import InferenceBusyError
from models.ocr.base_ocr import BaseOCR, OCRInputRegion, OCRTextResult
from models.ocr.common import ModelFilesMissingError, OcrEngineError
from models.ocr.postprocess import (
    is_better_cross_engine_result,
    should_trigger_confidence_fallback,
    text_matches_expected_script,
    text_script_counts,
)
from models.ocr.registry import (
    AUTO_KEY,
    OCR_MODELS,
    _default_model_candidates_for_language,
    _model_supports_language,
    get_ocr_engine_resolver,
    get_ocr_readiness_checker,
)
from models.ocr.script_router import (
    HIBI_GLOBAL_MODEL_ID,
    OSD_ROUTER_MODEL_ID,
    ROUTER_MODEL_KEYS,
    ScriptDetection,
    get_cached_script_router,
    osd_router_runtime_ready,
    recommend_ocr_model_for_region,
)

logger = logging.getLogger(__name__)

HIBI_GLOBAL_STRATEGY_VERSION: Final[str] = "hibi-global-v1.1"

type ResolveTargetEngine = Callable[[str, bool, str | None], tuple[str, BaseOCR]]
type DetectScriptFn = Callable[[np.ndarray], ScriptDetection]
type IsInstalledFn = Callable[[str], bool]
type IsReadyFn = Callable[[str, str], bool]
type ReleaseCompetingFn = Callable[[str, str], None]
type ContextFingerprintFn = Callable[[str], str]
type LanguageSource = Literal["hint", "observed", "script", "text_id", "indeterminate"]

_RECOVERABLE_CANDIDATE_ERRORS = (
    ModelFilesMissingError,
    ModelNotInstalledError,
    MissingDependencyError,
    OcrEngineError,
)

_WORD_RE: Final = re.compile(r"[^\W\d_]+(?:'[^\W\d_]+)?", re.UNICODE)
_VIETNAMESE_CHARS: Final = frozenset(
    "ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ"
)
_UKRAINIAN_EXCLUSIVE: Final = frozenset("іїєґ")
_TRADITIONAL_HINTS: Final = frozenset(
    "這們來說麼對過還體國學書機氣點聽讀寫歡誰裡邊樣給從讓嗎呢吧啊哦嘛啦"
)
_SIMPLIFIED_HINTS: Final = frozenset(
    "这们来说么对过还体国学书机气点听读写欢谁里边样给从让吗呢吧啊哦嘛啦"
)

_MIN_LATIN_SCORE: Final = 2.4
_MIN_RELATIVE_MARGIN: Final = 0.25
_MIN_CYRILLIC_LETTERS: Final = 4
_SHORT_LATIN_MIN_LETTERS: Final = 6


@dataclass(frozen=True, slots=True)
class RegionLanguageIdentification:
    language: str | None
    script: str
    confidence: float
    source: LanguageSource
    ambiguous: bool


@dataclass(frozen=True, slots=True)
class _LatinProfile:
    words: frozenset[str]
    exclusive_chars: frozenset[str]
    diacritic_chars: frozenset[str]
    trigrams: frozenset[str]
    affixes: tuple[str, ...] = ()


_LATIN_PROFILES: Final[Mapping[str, _LatinProfile]] = {
    "pt-br": _LatinProfile(
        words=frozenset(
            {
                "não", "nao", "você", "voce", "vocês", "voces", "está", "estao", "estão",
                "estou", "estava", "isso", "isto", "esse", "essa", "aquele", "aquela",
                "para", "com", "mais", "muito", "muita", "mas", "porque", "porquê",
                "então", "entao", "aqui", "agora", "também", "tambem", "ainda", "onde",
                "tudo", "nada", "algo", "eles", "elas", "ele", "ela", "meu", "minha",
                "meus", "minhas", "seu", "sua", "seus", "suas", "nosso", "nossa",
                "tem", "tenho", "tinha", "foi", "vai", "vou", "vamos", "fazer", "feito",
                "pode", "posso", "quero", "sabe", "sei", "acho", "bem", "bom", "boa",
                "dia", "noite", "claro", "mesmo", "mesma", "sempre", "nunca", "só",
                "uma", "uns", "umas", "dos", "das", "pelo", "pela", "pelos", "pelas",
                "nos", "nas", "num", "numa", "que", "quem", "qual", "quando", "como",
                "já", "ja", "até", "ate", "sim", "oi", "olá", "ola", "obrigado", "obrigada",
                "desculpa", "senhor", "senhora", "gente", "coisa", "coisas", "tempo",
                "vez", "vezes", "hoje", "ontem", "amanhã", "amanha", "assim", "depois",
                "antes", "sobre", "entre", "contra", "sem", "pra", "pro", "tá", "ta",
                "né", "ne", "cara", "mano", "pise", "pisar", "fala", "falar", "ver",
                "olha", "olhar", "certo", "verdade", "mundo", "vida", "casa", "nome",
                "aqui", "ali", "lá", "la", "alguém", "ninguém", "todos", "todas",
                "outro", "outra", "outros", "outras", "cada", "qualquer", "nem",
            }
        ),
        exclusive_chars=frozenset("ãõ"),
        diacritic_chars=frozenset("çêâôáéíóúà"),
        trigrams=frozenset(
            {
                "ção", "çõe", "não", "nha", "nho", "lha", "lho", "ent", "que", "est",
                "com", "par", "por", "ado", "ida", "nte", "sta", "ais", "ito", "meu",
                "sua", "voc", "ind", "amb", "mbe", "iss", "aqu", "ago", "ora", "ndo",
            }
        ),
        affixes=("ção", "ções", "mente", "inho", "inha", "ando", "endo", "indo"),
    ),
    "es": _LatinProfile(
        words=frozenset(
            {
                "qué", "que", "cómo", "como", "dónde", "donde", "cuándo", "cuando",
                "quién", "quien", "cuál", "cual", "pero", "para", "con", "más", "mas",
                "muy", "esto", "esta", "este", "estos", "estas", "ese", "esa", "eso",
                "está", "están", "estan", "estoy", "estás", "estas", "estaba", "eres",
                "soy", "somos", "son", "era", "fue", "tengo", "tiene", "tienen",
                "tienes", "puede", "puedo", "puedes", "pueden", "quiero", "quiere",
                "quieres", "sabes", "sabe", "aquí", "aqui", "ahora", "también", "tambien",
                "todavía", "todavia", "todo", "toda", "todos", "todas", "nada", "algo",
                "alguien", "nadie", "nosotros", "vosotros", "ellos", "ellas", "usted",
                "ustedes", "los", "las", "del", "una", "uno", "unos", "unas", "por",
                "sin", "sobre", "hacia", "hasta", "desde", "entre", "entonces", "así",
                "asi", "sí", "hola", "gracias", "perdón", "perdon", "señor", "señora",
                "señorita", "niño", "niña", "año", "años", "mañana", "bien", "mal",
                "bueno", "buena", "buenos", "buenas", "claro", "siempre", "nunca",
                "solo", "sólo", "hacer", "hecho", "decir", "dijo", "ver", "mirar",
                "mira", "oye", "vamos", "voy", "vas", "va", "van", "hay", "había",
                "habia", "porque", "pues", "aunque", "mientras", "después", "despues",
                "antes", "luego", "ya", "aún", "aun", "mi", "mis", "tu", "tus", "su",
                "sus", "nuestro", "nuestra", "otro", "otra", "otros", "otras", "cada",
                "cualquier", "ni", "tal", "vez", "tiempo", "vida", "mundo", "casa",
            }
        ),
        exclusive_chars=frozenset("ñ¿¡"),
        diacritic_chars=frozenset("áéíóúü"),
        trigrams=frozenset(
            {
                "ció", "ión", "que", "est", "ent", "los", "las", "con", "par", "por",
                "ado", "ido", "nte", "sta", "ero", "ien", "ue ", "del", "una", "mos",
                "tan", "ten", "pue", "qui", "per", "tod", "nad", "alg", "ell", "lla",
            }
        ),
        affixes=("ción", "ciones", "mente", "iendo", "ando", "ísimo", "ísima"),
    ),
    "id": _LatinProfile(
        words=frozenset(
            {
                "yang", "tidak", "tak", "nggak", "enggak", "gak", "ga", "bisa", "dapat",
                "dengan", "untuk", "buat", "dari", "ini", "itu", "aku", "kamu", "kau",
                "engkau", "dia", "kami", "kita", "mereka", "saya", "anda", "ada",
                "sudah", "udah", "belum", "akan", "mau", "ingin", "juga", "kalau",
                "kalo", "jika", "bila", "karena", "karna", "sebab", "tapi", "tetapi",
                "namun", "bukan", "jangan", "harus", "perlu", "boleh", "apa", "apakah",
                "siapa", "dimana", "di", "mana", "kenapa", "mengapa", "bagaimana",
                "gimana", "kapan", "berapa", "lagi", "saja", "aja", "hanya", "cuma",
                "semua", "seluruh", "banyak", "sedikit", "seperti", "kayak", "dalam",
                "pada", "oleh", "atau", "dan", "ke", "nya", "lah", "kah", "pun",
                "banget", "sekali", "sangat", "kok", "sih", "dong", "kan", "nih",
                "tuh", "deh", "ya", "iya", "halo", "hai", "terima", "kasih", "maaf",
                "tolong", "permisi", "selamat", "pagi", "siang", "sore", "malam",
                "benar", "salah", "baik", "buruk", "besar", "kecil", "baru", "lama",
                "orang", "waktu", "hari", "rumah", "tahu", "tau", "lihat", "bilang",
                "kata", "katanya", "katamu", "punya", "jadi", "menjadi", "pergi",
                "datang", "pulang", "makan", "minum", "tidur", "kerja", "main",
                "masih", "memang", "emang", "mungkin", "pasti", "tentu", "selalu",
                "pernah", "sama", "lain", "sendiri", "sini", "situ", "sana", "sekarang",
            }
        ),
        exclusive_chars=frozenset(),
        diacritic_chars=frozenset(),
        trigrams=frozenset(
            {
                "ang", "yan", "tid", "ida", "dak", "kan", "nya", "men", "eng", "ber",
                "ter", "per", "den", "nga", "gan", "unt", "ntu", "tuk", "dar", "ari",
                "kam", "amu", "aku", "sud", "dah", "jug", "uga", "kal", "lau", "kar",
                "ren", "tap", "buk", "jan", "har", "rus", "apa", "sia", "ken", "nap",
            }
        ),
        affixes=("meng", "meny", "memb", "mend", "ber", "ter", "nya", "kan", "lah", "kah"),
    ),
    "en": _LatinProfile(
        words=frozenset(
            {
                "the", "and", "that", "have", "for", "not", "with", "you", "this",
                "but", "from", "they", "his", "her", "she", "him", "will", "would",
                "there", "their", "what", "about", "which", "when", "make", "can",
                "like", "just", "know", "take", "into", "your", "some", "could",
                "them", "than", "then", "only", "come", "over", "think", "also",
                "back", "after", "work", "first", "well", "even", "want", "because",
                "these", "those", "give", "most", "really", "don't", "dont", "can't",
                "cant", "won't", "wont", "i'm", "it's", "you're", "we're", "they're",
                "that's", "what's", "he's", "she's", "isn't", "aren't", "wasn't",
                "weren't", "didn't", "doesn't", "haven't", "hasn't", "hadn't",
                "was", "were", "been", "being", "are", "should", "might", "must",
                "where", "who", "why", "how", "here", "now", "very", "much", "more",
                "good", "right", "going", "still", "never", "always", "something",
                "nothing", "everything", "everyone", "someone", "anyone", "please",
                "thank", "thanks", "sorry", "hello", "yeah", "yep", "nope", "hey",
                "out", "all", "one", "two", "get", "got", "see", "say", "said",
                "did", "does", "done", "had", "has", "our", "its", "way", "day",
                "time", "year", "people", "man", "woman", "boy", "girl", "friend",
                "wait", "stop", "look", "listen", "help", "need", "let", "let's",
                "before", "again", "already", "enough", "too", "every", "other",
                "through", "while", "since", "until", "without", "between", "under",
            }
        ),
        exclusive_chars=frozenset(),
        diacritic_chars=frozenset(),
        trigrams=frozenset(
            {
                "the", "and", "ing", "tha", "hat", "her", "ere", "for", "ent", "ion",
                "ter", "was", "you", "ith", "ver", "all", "wit", "thi", "tio", "his",
                "not", "but", "oul", "uld", "ght", "ave", "hav", "whe", "whi", "out",
            }
        ),
        affixes=("ing", "tion", "ment", "ness", "able", "ible", "ough", "'ve", "'ll", "n't"),
    ),
    "de": _LatinProfile(
        words=frozenset(
            {
                "ich", "nicht", "und", "das", "ist", "ein", "eine", "einen", "einem",
                "einer", "der", "die", "den", "dem", "des", "mit", "auf", "für", "fur",
                "von", "aus", "aber", "auch", "noch", "schon", "hier", "jetzt", "warum",
                "wie", "was", "wer", "wo", "wann", "wir", "ihr", "sie", "mein", "meine",
                "dein", "deine", "sein", "seine", "unser", "habe", "haben", "hat",
                "hatte", "kann", "können", "konnen", "wird", "werden", "wurde", "muss",
                "müssen", "mussen", "sehr", "immer", "wieder", "etwas", "nichts", "alles",
                "alle", "oder", "wenn", "weil", "dass", "daß", "doch", "mal", "nur",
                "denn", "dann", "dort", "über", "uber", "unter", "nach", "vor", "bei",
                "zum", "zur", "vom", "bis", "durch", "gegen", "ohne", "hallo", "danke",
                "bitte", "ja", "nein", "gut", "besser", "mehr", "viel", "wenig", "ganz",
                "zeit", "welt", "leben", "mensch", "leute", "filme", "suche", "menü",
                "einstellungen", "nachricht", "nachrichten", "schreiben", "senden",
                "bist", "sind", "war", "waren", "will", "wollen", "soll", "sollen",
                "darf", "mach", "machen", "gehen", "geht", "kommt", "kommen", "sehen",
                "sagen", "weiß", "weiss", "wissen", "glauben", "echt", "wirklich",
            }
        ),
        exclusive_chars=frozenset("ß"),
        diacritic_chars=frozenset("äöü"),
        trigrams=frozenset(
            {
                "sch", "ich", "ein", "und", "die", "der", "den", "cht", "che", "ung",
                "gen", "ber", "ver", "ter", "ach", "ist", "nic", "auf", "aus", "mit",
                "für", "abe", "auc", "noc", "hon", "wir", "sie", "hab", "kan", "all",
            }
        ),
        affixes=("ung", "keit", "heit", "lich", "isch", "chen", "lein", "schaft"),
    ),
    "fr": _LatinProfile(
        words=frozenset(
            {
                "je", "tu", "il", "elle", "on", "nous", "vous", "ils", "elles", "les",
                "des", "une", "un", "le", "la", "du", "au", "aux", "dans", "pour",
                "avec", "sur", "sous", "sans", "chez", "entre", "vers", "pas", "plus",
                "mais", "très", "tres", "tout", "toute", "tous", "toutes", "rien",
                "suis", "est", "es", "sommes", "êtes", "etes", "sont", "était", "etait",
                "avoir", "être", "etre", "fait", "faire", "comme", "aussi", "ici",
                "maintenant", "pourquoi", "quoi", "qui", "que", "quand", "où", "ou",
                "comment", "oui", "non", "merci", "bonjour", "salut", "pardon", "bien",
                "mal", "bon", "bonne", "alors", "encore", "déjà", "deja", "toujours",
                "jamais", "peut", "peux", "veux", "veut", "sais", "sait", "vais", "va",
                "allons", "aller", "voir", "dire", "mon", "ma", "mes", "ton", "ta",
                "tes", "son", "sa", "ses", "notre", "votre", "leur", "leurs", "ce",
                "cet", "cette", "ces", "cela", "ça", "ca", "c'est", "j'ai", "qu'il",
                "qu'elle", "n'est", "d'un", "d'une", "l'on", "quelque", "chose",
            }
        ),
        exclusive_chars=frozenset("œæ"),
        diacritic_chars=frozenset("çèêàùûôîéëï"),
        trigrams=frozenset(
            {
                "ent", "les", "que", "des", "ion", "ait", "ous", "est", "our", "pou",
                "ave", "vec", "dan", "ans", "pas", "mai", "ais", "tou", "out", "sui",
                "uis", "vou", "nou", "ell", "lle", "aux", "eut", "eau", "eux", "eur",
            }
        ),
        affixes=("ment", "tion", "ique", "euse", "eurs", "aient", "ions"),
    ),
    "nl": _LatinProfile(
        words=frozenset(
            {
                "het", "een", "van", "dat", "die", "deze", "dit", "niet", "met", "voor",
                "zijn", "ben", "bent", "was", "waren", "maar", "ook", "nog", "wel",
                "naar", "bij", "aan", "uit", "door", "over", "onder", "tegen", "waar",
                "wat", "wie", "hoe", "waarom", "wanneer", "ik", "jij", "je", "hij",
                "zij", "ze", "wij", "we", "jullie", "mijn", "jouw", "ons", "onze",
                "hun", "haar", "heel", "erg", "goed", "slecht", "niets", "niks", "alles",
                "alle", "altijd", "nooit", "hier", "daar", "nu", "toen", "dan", "als",
                "want", "omdat", "toch", "dus", "zelfs", "alleen", "meer", "veel",
                "hebben", "heb", "hebt", "heeft", "kan", "kunnen", "wil", "willen",
                "moet", "moeten", "zal", "zullen", "gaan", "gaat", "kom", "komt",
                "komen", "zien", "ziet", "zeggen", "zegt", "weet", "weten", "bedankt",
                "dank", "hallo", "hoi", "doei", "ja", "nee", "echt", "gewoon", "even",
            }
        ),
        exclusive_chars=frozenset(),
        diacritic_chars=frozenset("ëïéè"),
        trigrams=frozenset(
            {
                "een", "het", "van", "aar", "oor", "ijk", "ing", "ver", "sch", "iet",
                "nie", "dat", "die", "met", "voo", "zij", "maa", "ook", "naa", "bij",
                "aan", "uit", "doo", "ove", "ond", "waa", "wat", "hoe", "mij", "hee",
            }
        ),
        affixes=("lijk", "heid", "ing", "tie", "tje", "pje"),
    ),
    "it": _LatinProfile(
        words=frozenset(
            {
                "che", "non", "per", "con", "una", "uno", "del", "della", "dei", "delle",
                "nel", "nella", "nei", "nelle", "sul", "sulla", "sono", "sei", "siamo",
                "siete", "era", "questo", "questa", "questi", "queste", "quello",
                "quella", "anche", "molto", "tutto", "tutta", "tutti", "tutte", "niente",
                "nulla", "sempre", "ancora", "adesso", "ora", "qui", "qua", "perché",
                "perche", "cosa", "chi", "come", "dove", "quando", "quale", "io", "tu",
                "lui", "lei", "noi", "voi", "loro", "mio", "mia", "miei", "mie", "tuo",
                "tua", "suo", "sua", "nostro", "vostro", "grazie", "prego", "ciao",
                "scusa", "bene", "male", "buono", "buona", "essere", "avere", "fare",
                "dire", "solo", "dopo", "prima", "senza", "sopra", "sotto", "tra",
                "fra", "ma", "però", "pero", "quindi", "allora", "davvero", "proprio",
                "posso", "può", "puo", "voglio", "vuole", "possono", "abbiamo", "hanno",
            }
        ),
        exclusive_chars=frozenset(),
        diacritic_chars=frozenset("àèéìòù"),
        trigrams=frozenset(
            {
                "che", "gli", "non", "per", "con", "ell", "lla", "del", "nel", "ion",
                "one", "ent", "nte", "ato", "ito", "ono", "son", "que", "ues", "sto",
                "sta", "anc", "nch", "mol", "olt", "tut", "utt", "sem", "pre", "com",
            }
        ),
        affixes=("zione", "zioni", "mente", "issimo", "issima", "ando", "endo"),
    ),
    "tr": _LatinProfile(
        words=frozenset(
            {
                "ve", "bir", "bu", "şu", "su", "ne", "ben", "sen", "biz", "siz",
                "onlar", "değil", "degil", "için", "icin", "ile", "ama", "fakat",
                "çünkü", "cunku", "çok", "cok", "daha", "en", "her", "hiç", "hic",
                "var", "yok", "evet", "hayır", "hayir", "nasıl", "nasil", "neden",
                "nerede", "kim", "şimdi", "simdi", "burada", "orada", "teşekkür",
                "merhaba", "lütfen", "lutfen", "iyi", "kötü", "güzel", "tamam",
            }
        ),
        exclusive_chars=frozenset("ğışçöüİ"),
        diacritic_chars=frozenset("ğışçöü"),
        trigrams=frozenset({"lar", "ler", "bir", "ini", "yor", "duk", "dik", "miş", "mus"}),
        affixes=("lar", "ler", "yor", "mış", "miş", "mak", "mek"),
    ),
    "pl": _LatinProfile(
        words=frozenset(
            {
                "nie", "tak", "jest", "są", "to", "ten", "ta", "te", "się", "sie",
                "jak", "co", "kto", "gdzie", "kiedy", "dlaczego", "ale", "lub", "albo",
                "oraz", "dla", "przez", "przed", "przy", "nad", "pod", "bez", "już",
                "juz", "jeszcze", "bardzo", "wszystko", "nic", "zawsze", "nigdy",
                "teraz", "tutaj", "tam", "może", "moze", "muszę", "chcę", "wiem",
                "dziękuję", "proszę", "cześć", "dobrze", "źle", "tylko", "też",
            }
        ),
        exclusive_chars=frozenset("ąćęłńśźż"),
        diacritic_chars=frozenset("ąćęłńóśźż"),
        trigrams=frozenset({"nie", "prz", "rze", "cz ", "sz ", "dzi", "cie", "kie", "jest"}),
        affixes=("ość", "enie", "anie", "ować"),
    ),
}

_RUSSIAN_WORDS: Final[frozenset[str]] = frozenset(
    {
        "что", "это", "как", "не", "на", "по", "но", "да", "нет", "он", "она",
        "они", "мы", "вы", "ты", "его", "ее", "её", "их", "мне", "меня", "тебя",
        "тебе", "нас", "вас", "так", "уже", "еще", "ещё", "тут", "там", "где",
        "кто", "почему", "зачем", "если", "тоже", "только", "все", "всё", "всех",
        "было", "быть", "будет", "может", "можно", "нужно", "надо", "очень",
        "просто", "сейчас", "потом", "здесь", "теперь", "когда", "чтобы", "или",
        "для", "при", "про", "без", "через", "после", "перед", "между", "даже",
        "хочу", "знаю", "скажи", "смотри", "подожди", "спасибо", "привет",
    }
)


def _extract_words(text: str) -> list[str]:
    return [match.group(0).lower() for match in _WORD_RE.finditer(text)]


def _score_latin_language(text: str, words: Sequence[str]) -> tuple[str | None, float]:
    lowered = text.lower()
    # Count raw Latin letters
    latin_letters = sum(
        1 for ch in lowered if ch.isalpha() and "LATIN" in unicodedata.name(ch, "")
    )
    has_exclusive = {
        lang: sum(1 for ch in lowered if ch in profile.exclusive_chars)
        for lang, profile in _LATIN_PROFILES.items()
    }
    if latin_letters < _SHORT_LATIN_MIN_LETTERS and not any(has_exclusive.values()):
        # Very short strings like "OK", "HI", "NO", "A", "BOOM" cannot reliably
        # distinguish Latin languages unless they carry exclusive orthography.
        return None, 0.0

    # Build character trigrams across word tokens
    trigram_list: list[str] = []
    for word in words:
        if len(word) >= 3:
            for i in range(len(word) - 2):
                trigram_list.append(word[i : i + 3])

    scores: dict[str, float] = {}
    for lang, profile in _LATIN_PROFILES.items():
        score = 0.0
        # 1. Exclusive orthographic signals (e.g. ñ/¿/¡ for es, ã/õ for pt-br, ß for de)
        score += has_exclusive[lang] * 3.5
        # 2. Secondary diacritic signals
        if profile.diacritic_chars:
            diacritic_hits = sum(1 for ch in lowered if ch in profile.diacritic_chars)
            score += min(diacritic_hits, 4) * 0.65
        # 3. High-signal function words / vocabulary
        word_hits = 0
        for word in words:
            if word in profile.words:
                word_hits += 1
                score += 1.8 if len(word) >= 4 else 1.15
        # 4. Morphological affixes
        for word in words:
            if len(word) >= 5:
                for affix in profile.affixes:
                    if word.startswith(affix) or word.endswith(affix):
                        score += 0.9
                        break
        # 5. Character trigrams (bounded so long proper nouns don't dominate)
        tg_hits = sum(1 for tg in trigram_list if tg in profile.trigrams)
        score += min(tg_hits, 12) * 0.35
        scores[lang] = score

    ranked = sorted(scores.items(), key=lambda item: item[1], reverse=True)
    top_lang, top_score = ranked[0]
    second_score = ranked[1][1] if len(ranked) > 1 else 0.0
    if top_score < _MIN_LATIN_SCORE:
        return None, 0.0
    margin = (top_score - second_score) / max(1e-9, top_score)
    if margin < _MIN_RELATIVE_MARGIN:
        return None, 0.0
    confidence = min(0.99, 0.55 + 0.44 * margin)
    return top_lang, round(confidence, 4)


def identify_text_language(
    text: str,
    *,
    allowed_script: str | None = None,
    observed_language: str | None = None,
) -> RegionLanguageIdentification:
    """Identify one region's language from text, script, and observed provider hint.

    Returns ``language=None, ambiguous=True`` whenever text is numeric, too short,
    mixed without a clear dominant language, or below confidence margin — never
    forcing ``en`` by default.
    """
    cleaned = text.strip()
    if not cleaned:
        return RegionLanguageIdentification(
            language=None,
            script="unknown",
            confidence=0.0,
            source="indeterminate",
            ambiguous=True,
        )

    counts = text_script_counts(cleaned)
    cjk_total = counts["kana"] + counts["han"] + counts["hangul"]
    letter_total = (
        cjk_total
        + counts["latin"]
        + counts["cyrillic"]
        + counts["arabic"]
        + counts["thai"]
    )
    if letter_total == 0:
        script = "numeric" if counts["digits"] > 0 else "unknown"
        return RegionLanguageIdentification(
            language=None,
            script=script,
            confidence=0.0,
            source="indeterminate",
            ambiguous=True,
        )

    # Guard heavily mixed CJK + Latin so we don't fabricate a single language.
    if cjk_total > 0 and counts["latin"] > 0:
        cjk_ratio = cjk_total / letter_total
        latin_ratio = counts["latin"] / letter_total
        if 0.25 <= cjk_ratio <= 0.75 and 0.25 <= latin_ratio <= 0.75:
            return RegionLanguageIdentification(
                language=None,
                script="mixed",
                confidence=0.0,
                source="indeterminate",
                ambiguous=True,
            )

    # Japanese (Kana present)
    if counts["kana"] > 0 and (counts["kana"] + counts["han"]) / letter_total >= 0.5:
        return RegionLanguageIdentification(
            language="ja",
            script="japanese",
            confidence=0.95,
            source="script",
            ambiguous=False,
        )

    # Korean (Hangul present)
    if counts["hangul"] > 0 and counts["hangul"] / letter_total >= 0.5:
        return RegionLanguageIdentification(
            language="ko",
            script="hangul",
            confidence=0.95,
            source="script",
            ambiguous=False,
        )

    # Han-only (could be Chinese or Japanese kanji without kana)
    if counts["han"] > 0 and counts["han"] / letter_total >= 0.5:
        if allowed_script == "japanese":
            return RegionLanguageIdentification(
                language="ja",
                script="japanese",
                confidence=0.85,
                source="script",
                ambiguous=False,
            )
        if allowed_script == "hant":
            return RegionLanguageIdentification(
                language="zh-tw",
                script="hant",
                confidence=0.9,
                source="script",
                ambiguous=False,
            )
        if allowed_script == "hans":
            return RegionLanguageIdentification(
                language="zh-cn",
                script="hans",
                confidence=0.9,
                source="script",
                ambiguous=False,
            )
        trad_hits = sum(1 for ch in cleaned if ch in _TRADITIONAL_HINTS)
        simp_hits = sum(1 for ch in cleaned if ch in _SIMPLIFIED_HINTS)
        if trad_hits > simp_hits and trad_hits >= 1:
            return RegionLanguageIdentification(
                language="zh-tw",
                script="hant",
                confidence=0.82,
                source="text_id",
                ambiguous=False,
            )
        if simp_hits > trad_hits and simp_hits >= 1:
            return RegionLanguageIdentification(
                language="zh-cn",
                script="hans",
                confidence=0.82,
                source="text_id",
                ambiguous=False,
            )
        if observed_language:
            norm_obs = normalize_language_code(observed_language, default="", allow_auto=False)
            if norm_obs in {"ja", "zh", "zh-cn", "zh-tw"}:
                return RegionLanguageIdentification(
                    language=norm_obs,
                    script="hans" if norm_obs != "zh-tw" else "hant",
                    confidence=0.75,
                    source="observed",
                    ambiguous=False,
                )
        return RegionLanguageIdentification(
            language=None,
            script="han",
            confidence=0.0,
            source="indeterminate",
            ambiguous=True,
        )

    # Thai
    if counts["thai"] > 0 and counts["thai"] / letter_total >= 0.5:
        return RegionLanguageIdentification(
            language="th",
            script="thai",
            confidence=0.95,
            source="script",
            ambiguous=False,
        )

    # Cyrillic (separate script from Russian/Ukrainian)
    if counts["cyrillic"] > 0 and counts["cyrillic"] / letter_total >= 0.5:
        lowered = cleaned.lower()
        if any(ch in _UKRAINIAN_EXCLUSIVE for ch in lowered):
            return RegionLanguageIdentification(
                language="uk",
                script="cyrillic",
                confidence=0.92,
                source="text_id",
                ambiguous=False,
            )
        words = _extract_words(cleaned)
        if counts["cyrillic"] < _MIN_CYRILLIC_LETTERS:
            return RegionLanguageIdentification(
                language=None,
                script="cyrillic",
                confidence=0.0,
                source="indeterminate",
                ambiguous=True,
            )
        ru_hits = sum(1 for w in words if w in _RUSSIAN_WORDS)
        if ru_hits >= 1 or counts["cyrillic"] >= 8:
            return RegionLanguageIdentification(
                language="ru",
                script="cyrillic",
                confidence=0.85 if ru_hits >= 1 else 0.72,
                source="text_id",
                ambiguous=False,
            )
        if observed_language:
            norm_obs = normalize_language_code(observed_language, default="", allow_auto=False)
            if norm_obs in {"ru", "uk", "bg", "sr", "be"}:
                return RegionLanguageIdentification(
                    language=norm_obs,
                    script="cyrillic",
                    confidence=0.72,
                    source="observed",
                    ambiguous=False,
                )
        return RegionLanguageIdentification(
            language=None,
            script="cyrillic",
            confidence=0.0,
            source="indeterminate",
            ambiguous=True,
        )

    # Arabic script (could be ar/fa/ur — check observed hint, else keep uncertain if short)
    if counts["arabic"] > 0 and counts["arabic"] / letter_total >= 0.5:
        if observed_language:
            norm_obs = normalize_language_code(observed_language, default="", allow_auto=False)
            if norm_obs in {"ar", "fa", "ur"}:
                return RegionLanguageIdentification(
                    language=norm_obs,
                    script="arabic",
                    confidence=0.75,
                    source="observed",
                    ambiguous=False,
                )
        return RegionLanguageIdentification(
            language=None,
            script="arabic",
            confidence=0.0,
            source="indeterminate",
            ambiguous=True,
        )

    # Latin script
    if counts["latin"] > 0 and counts["latin"] / letter_total >= 0.5:
        lowered = cleaned.lower()
        viet_hits = sum(1 for ch in lowered if ch in _VIETNAMESE_CHARS)
        if viet_hits >= 2 and any(ch in "đơưă" for ch in lowered):
            return RegionLanguageIdentification(
                language="vi",
                script="latin",
                confidence=0.92,
                source="text_id",
                ambiguous=False,
            )
        words = _extract_words(cleaned)
        detected, conf = _score_latin_language(cleaned, words)
        if detected is not None:
            return RegionLanguageIdentification(
                language=detected,
                script="latin",
                confidence=conf,
                source="text_id",
                ambiguous=False,
            )
        if observed_language:
            norm_obs = normalize_language_code(observed_language, default="", allow_auto=False)
            if norm_obs and text_matches_expected_script(cleaned, expected_language=norm_obs):
                return RegionLanguageIdentification(
                    language=norm_obs,
                    script="latin",
                    confidence=0.7,
                    source="observed",
                    ambiguous=False,
                )
        return RegionLanguageIdentification(
            language=None,
            script="latin",
            confidence=0.0,
            source="indeterminate",
            ambiguous=True,
        )

    return RegionLanguageIdentification(
        language=None,
        script="unknown",
        confidence=0.0,
        source="indeterminate",
        ambiguous=True,
    )


def _default_resolve_engine(
    language: str, has_gpu: bool, model_key: str | None
) -> tuple[str, BaseOCR]:
    resolver = get_ocr_engine_resolver()
    if resolver is None:
        raise RuntimeError(
            "OCR engine resolver is not registered. Import models.ocr.factory or inject resolve_engine."
        )
    return resolver(language, has_gpu, model_key)


def _default_is_ready(model_key: str, language: str) -> bool:
    if not model_key or model_key == AUTO_KEY or model_key in ROUTER_MODEL_KEYS:
        return False
    checker = get_ocr_readiness_checker()
    if checker is not None:
        return checker(model_key, language)
    return model_is_installed(model_key)


def _attach_model_key(exc: BaseException, model_key: str) -> None:
    if not model_key or getattr(exc, "model_key", None):
        return
    try:
        setattr(exc, "model_key", model_key)
    except (AttributeError, TypeError):
        pass


def _candidates_for_script_or_language(
    *,
    script: str,
    language: str | None,
    bbox: tuple[int, int, int, int],
    page_size: tuple[int, int],
    has_gpu: bool,
    low_vram: bool,
    is_installed_fn: IsInstalledFn | None = None,
    is_ready_fn: IsReadyFn | None = None,
    exclude: frozenset[str] = frozenset(),
) -> list[tuple[str, str]]:
    """Return ordered ``(engine_key, target_language)`` leaf candidates.

    Strictly excludes router keys (``osd_script_router``, ``hibi_global``) to
    prevent recursion, and checks individual runtime readiness before selection.
    """
    forbidden = ROUTER_MODEL_KEYS | exclude
    ordered: list[tuple[str, str]] = []
    seen_keys: set[str] = set()

    def _ready(key: str, target_lang: str) -> bool:
        if not key or key in forbidden or key == AUTO_KEY:
            return False
        if is_ready_fn is not None:
            return bool(is_ready_fn(key, target_lang))
        if is_installed_fn is not None:
            return bool(is_installed_fn(key))
        return _default_is_ready(key, target_lang)

    def _add(key: str, target_lang: str) -> None:
        if not key or key in forbidden or key in seen_keys or key == AUTO_KEY:
            return
        if not _ready(key, target_lang):
            return
        seen_keys.add(key)
        ordered.append((key, target_lang))

    def _add_catalog_fallbacks(target_lang: str, *, multi_only: bool = False) -> None:
        for key, meta in OCR_MODELS.items():
            if key == AUTO_KEY or key in forbidden or key in seen_keys:
                continue
            langs = [str(item) for item in meta.get("languages", ())]
            if multi_only:
                if "multi" not in {lang.lower() for lang in langs}:
                    continue
            elif not _model_supports_language(langs, target_lang):
                continue
            _add(key, target_lang)

    if language and language != "auto":
        rec = recommend_ocr_model_for_region(
            detected_language=language,
            bbox=bbox,
            page_size=page_size,
            has_gpu=has_gpu,
            low_vram=low_vram,
            is_installed_fn=lambda k: _ready(k, language),
        )
        _add(rec, language)
        for cand in _default_model_candidates_for_language(language):
            _add(cand, language)
        # If Latin language requested (e.g. en/pt-br/es/id), allow the sibling
        # PaddleOCR Latin/English model as a single-swap alternative.
        if language == "en":
            _add("paddleocr_latin_v5", "pt-br")
        elif language in {"pt", "pt-br", "es", "fr", "de", "it", "nl", "id", "tr", "pl", "vi"}:
            _add("paddleocr_en_v5", "en")
        _add("easyocr", language)
        _add_catalog_fallbacks(language)
        return ordered

    # Script-constrained auto mode (no explicit language yet)
    if script == "japanese":
        return _candidates_for_script_or_language(
            script=script,
            language="ja",
            bbox=bbox,
            page_size=page_size,
            has_gpu=has_gpu,
            low_vram=low_vram,
            is_installed_fn=is_installed_fn,
            is_ready_fn=is_ready_fn,
            exclude=exclude,
        )
    if script == "hangul":
        return _candidates_for_script_or_language(
            script=script,
            language="ko",
            bbox=bbox,
            page_size=page_size,
            has_gpu=has_gpu,
            low_vram=low_vram,
            is_installed_fn=is_installed_fn,
            is_ready_fn=is_ready_fn,
            exclude=exclude,
        )
    if script in {"hans", "hant"}:
        lang = "zh-tw" if script == "hant" else "zh-cn"
        return _candidates_for_script_or_language(
            script=script,
            language=lang,
            bbox=bbox,
            page_size=page_size,
            has_gpu=has_gpu,
            low_vram=low_vram,
            is_installed_fn=is_installed_fn,
            is_ready_fn=is_ready_fn,
            exclude=exclude,
        )
    if script == "cyrillic":
        _add("paddleocr", "ru")
        _add("easyocr", "ru")
        _add_catalog_fallbacks("ru", multi_only=True)
        return ordered
    if script == "latin":
        # Prefer PaddleOCR Latin first for unknown Latin script so diacritics
        # in Portuguese/Spanish/German/French/Indonesian are not dropped by EN-only.
        _add("paddleocr_latin_v5", "pt-br")
        _add("paddleocr_en_v5", "en")
        _add("easyocr", "en")
        _add_catalog_fallbacks("en", multi_only=True)
        return ordered
    if script in {"arabic", "thai"}:
        lang = "ar" if script == "arabic" else "th"
        _add("easyocr", lang)
        _add_catalog_fallbacks(lang, multi_only=True)
        return ordered

    # OSD absent or unknown script: prefer broadest installed local engines
    # without guessing a false language.
    for key, fallback_lang in (
        ("paddleocr_latin_v5", "pt-br"),
        ("paddleocr_en_v5", "en"),
        ("easyocr", "en"),
        ("baberu_ocr_v1_2", "ja"),
        ("meiki_ocr", "ja"),
        ("manga_ocr", "ja"),
        ("pororo", "ko"),
        ("paddleocr_ch_v5", "zh-cn"),
        ("paddleocr", "ru"),
    ):
        _add(key, fallback_lang)
    _add_catalog_fallbacks("en")
    for key, meta in OCR_MODELS.items():
        if key == AUTO_KEY or key in forbidden or key in seen_keys:
            continue
        langs = [str(item) for item in meta.get("languages", ())]
        fallback_lang = next((item for item in langs if item.lower() != "multi"), "en")
        _add(key, fallback_lang)
    return ordered


def _engine_supports_language(engine_key: str, language: str) -> bool:
    meta = OCR_MODELS.get(engine_key)
    if meta is None:
        return True
    langs = [str(item) for item in meta.get("languages", ())]
    return _model_supports_language(langs, language)


class HibiGlobalOcrEngine(BaseOCR):
    """Per-region script + text-ID router with single-swap fallback and zero recursion."""

    key = HIBI_GLOBAL_MODEL_ID
    name = "Hibi Global OCR (Auto-Router)"
    batch_size = 8
    page_dependent_routing: ClassVar[bool] = True
    strategy_version: ClassVar[str] = HIBI_GLOBAL_STRATEGY_VERSION

    def __init__(
        self,
        *,
        use_gpu: bool = False,
        device_info: DeviceInfo | None = None,
        resolve_engine: ResolveTargetEngine | None = None,
        detect_script_fn: DetectScriptFn | None = None,
        is_installed_fn: IsInstalledFn | None = None,
        is_ready_fn: IsReadyFn | None = None,
        release_competing_fn: ReleaseCompetingFn | None = None,
        context_fingerprint_fn: ContextFingerprintFn | None = None,
        low_vram: bool | None = None,
    ) -> None:
        self.use_gpu = use_gpu
        self._device_info = device_info
        self._resolve_engine = resolve_engine or _default_resolve_engine
        self._detect_script_fn = detect_script_fn
        self._is_installed_fn = is_installed_fn
        self._is_ready_fn = is_ready_fn
        self._release_competing_fn = release_competing_fn
        self._context_fingerprint_fn = context_fingerprint_fn
        self._low_vram = low_vram
        self._lock = threading.Lock()
        self._last_detected_languages: dict[str, str] = {}
        self._last_identifications: dict[str, RegionLanguageIdentification] = {}
        self._last_device_decision: str | None = None
        self._active_leaf_engine: BaseOCR | None = None

    def _effective_low_vram(self) -> bool:
        if self._low_vram is not None:
            return self._low_vram
        return is_low_vram_gpu(self._device_info or get_device_info())

    def _is_candidate_ready(self, key: str, language: str) -> bool:
        if not key or key == AUTO_KEY or key in ROUTER_MODEL_KEYS:
            return False
        if self._is_ready_fn is not None:
            return bool(self._is_ready_fn(key, language))
        if self._is_installed_fn is not None:
            return bool(self._is_installed_fn(key))
        return _default_is_ready(key, language)

    def get_cache_context_fingerprint(self, language: str) -> str:
        if self._context_fingerprint_fn is not None:
            return self._context_fingerprint_fn(language)
        normalized = normalize_language_code(language, default="auto", allow_auto=True).lower()
        probe_lang = "en" if normalized in {"", "auto"} else normalized
        ready_keys: list[str] = []
        for key, meta in OCR_MODELS.items():
            if key == AUTO_KEY or key in ROUTER_MODEL_KEYS:
                continue
            if normalized not in {"", "auto"} and not _model_supports_language(
                meta["languages"], normalized
            ):
                continue
            if self._is_candidate_ready(key, probe_lang):
                ready_keys.append(key)
        osd_ready = self._detect_script_fn is not None or osd_router_runtime_ready()
        payload = {
            "strategy": self.strategy_version,
            "language": normalized,
            "has_gpu": bool(self.use_gpu),
            "low_vram": self._effective_low_vram(),
            "osd_ready": bool(osd_ready),
            "ready_executors": sorted(ready_keys),
        }
        canonical = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        return hashlib.sha256(canonical).hexdigest()[:32]

    @property
    def device_decision_reason(self) -> str | None:
        with self._lock:
            return self._last_device_decision

    def release(self) -> None:
        with self._lock:
            leaf = self._active_leaf_engine
            self._active_leaf_engine = None
        if leaf is not None:
            try:
                leaf.release()
            except Exception:  # noqa: BLE001
                logger.warning("hibi_global.leaf_release_failed", exc_info=True)

    @staticmethod
    def _check_cancelled(cancellation_event: asyncio.Event | None) -> None:
        raise_if_cancelled()
        if cancellation_event is not None and cancellation_event.is_set():
            raise ExecutionCancelledError("Execution cancelled by client.")

    def _release_previous_leaf(
        self,
        prev_key: str | None,
        prev_engine: BaseOCR | None,
        next_key: str,
    ) -> None:
        if prev_key is None or prev_key == next_key:
            return
        if prev_engine is not None:
            try:
                prev_engine.release()
            except Exception:  # noqa: BLE001
                logger.warning(
                    "hibi_global.competing_leaf_release_failed",
                    extra={"engine": prev_key, "next_engine": next_key},
                    exc_info=True,
                )
        with self._lock:
            if self._active_leaf_engine is prev_engine:
                self._active_leaf_engine = None
        if self._release_competing_fn is not None:
            self._release_competing_fn(prev_key, next_key)
        elif self.use_gpu:
            release_gpu_memory(force=True)

    def _detect_crop_script(self, crop_rgb: np.ndarray) -> ScriptDetection:
        if self._detect_script_fn is not None:
            return self._detect_script_fn(crop_rgb)
        if not osd_router_runtime_ready():
            return ScriptDetection(script="unknown", unambiguous_language=None)
        router_dir = resolve_model_dir(OSD_ROUTER_MODEL_ID)
        if router_dir is None:
            return ScriptDetection(script="unknown", unambiguous_language=None)
        try:
            return get_cached_script_router(router_dir).detect_script_info(crop_rgb)
        except Exception:  # noqa: BLE001 — OSD failure must degrade to unknown, never crash
            logger.warning("hibi_global.osd_failed_continuing_without_osd", exc_info=True)
            return ScriptDetection(script="unknown", unambiguous_language=None)

    def _run_group(
        self,
        rgb: Image.Image,
        regions: list[OCRInputRegion],
        *,
        engine_key: str,
        target_language: str,
        prev_leaf: list[tuple[str | None, BaseOCR | None]],
    ) -> tuple[str, list[OCRTextResult]]:
        if engine_key in ROUTER_MODEL_KEYS:
            raise RuntimeError(f"Router recursion blocked for target '{engine_key}'.")
        prev_key, prev_engine = prev_leaf[0]
        if prev_key is not None and prev_key != engine_key:
            self._release_previous_leaf(prev_key, prev_engine, engine_key)
            prev_leaf[0] = (None, None)
        try:
            selected_key, engine = self._resolve_engine(target_language, self.use_gpu, engine_key)
        except Exception as exc:
            _attach_model_key(exc, engine_key)
            raise
        resolved_key = selected_key or getattr(engine, "key", "") or engine_key
        if selected_key in ROUTER_MODEL_KEYS or getattr(engine, "key", "") in ROUTER_MODEL_KEYS:
            raise RuntimeError(
                f"Router recursion blocked: resolver returned router '{selected_key or engine.key}'."
            )
        with self._lock:
            self._active_leaf_engine = engine
        prev_leaf[0] = (resolved_key, engine)
        try:
            results = engine._recognize(rgb, regions, language=target_language)
        except Exception as exc:
            _attach_model_key(exc, resolved_key)
            raise
        decision = getattr(engine, "device_decision_reason", None)
        if isinstance(decision, str) and decision:
            with self._lock:
                self._last_device_decision = decision
        return resolved_key, results

    def consume_detected_languages(self) -> dict[str, str]:
        with self._lock:
            return dict(self._last_detected_languages)

    @property
    def last_identifications(self) -> dict[str, RegionLanguageIdentification]:
        with self._lock:
            return dict(self._last_identifications)

    async def recognize(
        self,
        image: Image.Image,
        regions: Sequence[OCRInputRegion],
        language: str = "en",
        *,
        cancellation_event: asyncio.Event | None = None,
    ) -> list[OCRTextResult]:
        return await self._run_batches(
            regions,
            cancellation_event,
            lambda batch: self._recognize_cancellable(
                image, batch, language, cancellation_event=cancellation_event
            ),
        )

    def _recognize(
        self,
        image: Image.Image,
        regions: list[OCRInputRegion],
        language: str = "auto",
    ) -> list[OCRTextResult]:
        return self._recognize_cancellable(
            image, regions, language, cancellation_event=None
        )

    def _recognize_cancellable(
        self,
        image: Image.Image,
        regions: list[OCRInputRegion],
        language: str = "auto",
        *,
        cancellation_event: asyncio.Event | None = None,
    ) -> list[OCRTextResult]:
        self._check_cancelled(cancellation_event)
        with self._lock:
            self._last_device_decision = None
        if not regions:
            with self._lock:
                self._last_detected_languages = {}
                self._last_identifications = {}
            return []

        rgb = image.convert("RGB")
        page_size = rgb.size
        low_vram = self._effective_low_vram()
        hint = normalize_language_code(language, default="auto", allow_auto=True)
        explicit_hint = hint if hint and hint != "auto" else None

        scripts_by_id: dict[str, ScriptDetection] = {}
        pass1_groups: dict[tuple[str, str], list[OCRInputRegion]] = {}
        pass1_engine_by_id: dict[str, str] = {}
        results_by_id: dict[str, OCRTextResult] = {}
        prev_leaf: list[tuple[str | None, BaseOCR | None]] = [(None, None)]

        try:
            for region in regions:
                self._check_cancelled(cancellation_event)
                x1, y1, x2, y2 = region.bbox
                crop = rgb.crop((max(0, x1), max(0, y1), min(rgb.width, x2), min(rgb.height, y2)))
                if crop.width <= 0 or crop.height <= 0:
                    results_by_id[region.id] = OCRTextResult.empty(region, model_key=self.key)
                    continue

                if explicit_hint is not None:
                    script_info = ScriptDetection(script="unknown", unambiguous_language=explicit_hint)
                else:
                    script_info = self._detect_crop_script(np.asarray(crop))
                scripts_by_id[region.id] = script_info

                candidates = _candidates_for_script_or_language(
                    script=script_info.script,
                    language=explicit_hint or script_info.unambiguous_language,
                    bbox=region.bbox,
                    page_size=page_size,
                    has_gpu=self.use_gpu,
                    low_vram=low_vram,
                    is_ready_fn=self._is_candidate_ready,
                )
                if not candidates:
                    results_by_id[region.id] = OCRTextResult.empty(region, model_key=self.key)
                    continue
                target_key, target_lang = candidates[0]
                pass1_engine_by_id[region.id] = target_key
                pass1_groups.setdefault((target_key, target_lang), []).append(region)

            # Pass 1: grouped execution by (engine, language)
            for (target_key, target_lang), grp_regions in pass1_groups.items():
                self._check_cancelled(cancellation_event)
                try:
                    resolved_key, grp_results = self._run_group(
                        rgb,
                        grp_regions,
                        engine_key=target_key,
                        target_language=target_lang,
                        prev_leaf=prev_leaf,
                    )
                    for reg, res in zip(grp_regions, grp_results, strict=False):
                        results_by_id[reg.id] = OCRTextResult(
                            id=reg.id,
                            bbox=reg.bbox,
                            text=res.text,
                            score=res.score,
                            source=reg.source,
                            detector_model_key=reg.detector_model_key,
                            model_key=res.model_key or resolved_key,
                        )
                except (
                    ExecutionCancelledError,
                    asyncio.CancelledError,
                    GpuOutOfMemoryError,
                    InferenceBusyError,
                ):
                    raise
                except _RECOVERABLE_CANDIDATE_ERRORS as exc:
                    if is_insufficient_memory_error(exc) or is_gpu_runtime_fallback_error(exc):
                        raise
                    logger.warning(
                        "hibi_global.pass1_group_failed",
                        extra={"engine": target_key, "language": target_lang, "error": str(exc)},
                    )
                    for reg in grp_regions:
                        results_by_id[reg.id] = OCRTextResult.empty(reg, model_key=target_key)
                self._check_cancelled(cancellation_event)

            # Identify language per region after pass 1 & plan at most ONE swap per region
            identifications: dict[str, RegionLanguageIdentification] = {}
            swap_groups: dict[tuple[str, str], list[OCRInputRegion]] = {}
            swapped_ids: set[str] = set()

            for region in regions:
                self._check_cancelled(cancellation_event)
                current = results_by_id.get(region.id)
                if current is None:
                    continue
                script_info = scripts_by_id.get(
                    region.id, ScriptDetection(script="unknown", unambiguous_language=None)
                )
                if explicit_hint is not None:
                    # Explicit valid hint has precedence when compatible with text.
                    ident = identify_text_language(
                        current.text,
                        allowed_script=None,
                        observed_language=explicit_hint,
                    )
                    if current.text.strip() and text_matches_expected_script(
                        current.text, expected_language=explicit_hint
                    ):
                        ident = RegionLanguageIdentification(
                            language=explicit_hint,
                            script=ident.script,
                            confidence=1.0,
                            source="hint",
                            ambiguous=False,
                        )
                else:
                    ident = identify_text_language(
                        current.text,
                        allowed_script=script_info.script if script_info.script != "unknown" else None,
                        observed_language=script_info.unambiguous_language,
                    )
                identifications[region.id] = ident

                used_key = pass1_engine_by_id.get(region.id, current.model_key)
                needs_swap = False
                if should_trigger_confidence_fallback(current.text, current.score):
                    needs_swap = True
                elif not text_matches_expected_script(
                    current.text,
                    expected_script=script_info.script if script_info.script != "unknown" else None,
                    expected_language=explicit_hint or ident.language,
                ):
                    needs_swap = True
                elif ident.language and not _engine_supports_language(used_key, ident.language):
                    needs_swap = True

                if not needs_swap or region.id in swapped_ids:
                    continue

                alt_candidates = _candidates_for_script_or_language(
                    script=(
                        ident.script
                        if ident.script not in {"unknown", "numeric", "mixed"}
                        else script_info.script
                    ),
                    language=explicit_hint or ident.language or script_info.unambiguous_language,
                    bbox=region.bbox,
                    page_size=page_size,
                    has_gpu=self.use_gpu,
                    low_vram=low_vram,
                    is_ready_fn=self._is_candidate_ready,
                    exclude=frozenset({used_key}),
                )
                if not alt_candidates:
                    continue
                alt_key, alt_lang = alt_candidates[0]
                swapped_ids.add(region.id)
                swap_groups.setdefault((alt_key, alt_lang), []).append(region)

            # Single alternative pass (strictly <= 1 engine swap per region)
            for (alt_key, alt_lang), grp_regions in swap_groups.items():
                self._check_cancelled(cancellation_event)
                try:
                    resolved_alt_key, alt_results = self._run_group(
                        rgb,
                        grp_regions,
                        engine_key=alt_key,
                        target_language=alt_lang,
                        prev_leaf=prev_leaf,
                    )
                except (
                    ExecutionCancelledError,
                    asyncio.CancelledError,
                    GpuOutOfMemoryError,
                    InferenceBusyError,
                ):
                    raise
                except _RECOVERABLE_CANDIDATE_ERRORS as exc:
                    if is_insufficient_memory_error(exc) or is_gpu_runtime_fallback_error(exc):
                        raise
                    logger.warning(
                        "hibi_global.swap_group_failed",
                        extra={"engine": alt_key, "language": alt_lang, "error": str(exc)},
                    )
                    continue
                self._check_cancelled(cancellation_event)

                for reg, alt_item in zip(grp_regions, alt_results, strict=False):
                    current = results_by_id[reg.id]
                    script_info = scripts_by_id.get(
                        reg.id, ScriptDetection(script="unknown", unambiguous_language=None)
                    )
                    expected_lang = explicit_hint or identifications[reg.id].language
                    if is_better_cross_engine_result(
                        alt_item.text,
                        alt_item.score,
                        current_text=current.text,
                        current_score=current.score,
                        expected_script=script_info.script if script_info.script != "unknown" else None,
                        expected_language=expected_lang,
                        same_engine=(resolved_alt_key == current.model_key),
                    ):
                        results_by_id[reg.id] = OCRTextResult(
                            id=reg.id,
                            bbox=reg.bbox,
                            text=alt_item.text,
                            score=alt_item.score,
                            source=reg.source,
                            detector_model_key=reg.detector_model_key,
                            model_key=alt_item.model_key or resolved_alt_key,
                        )
                        if explicit_hint is None:
                            identifications[reg.id] = identify_text_language(
                                alt_item.text,
                                allowed_script=(
                                    script_info.script if script_info.script != "unknown" else None
                                ),
                                observed_language=script_info.unambiguous_language,
                            )

            self._check_cancelled(cancellation_event)
            detected_langs = {
                reg_id: ident.language
                for reg_id, ident in identifications.items()
                if ident.language is not None and not ident.ambiguous
            }
            with self._lock:
                self._last_detected_languages = detected_langs
                self._last_identifications = identifications

            return [
                results_by_id.get(region.id, OCRTextResult.empty(region, model_key=self.key))
                for region in regions
            ]
        finally:
            with self._lock:
                self._active_leaf_engine = None
