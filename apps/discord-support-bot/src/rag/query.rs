use std::collections::HashSet;

use super::chunker::split_identifier_tokens;

pub fn encode_embedding(vec: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(vec.len() * 4);
    for &v in vec {
        bytes.extend_from_slice(&v.to_le_bytes());
    }
    bytes
}

pub fn decode_embedding(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(4)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let mut dot = 0.0_f32;
    let mut norm_a = 0.0_f32;
    let mut norm_b = 0.0_f32;
    for (&x, &y) in a.iter().zip(b.iter()) {
        dot += x * y;
        norm_a += x * x;
        norm_b += y * y;
    }
    let denom = norm_a.sqrt() * norm_b.sqrt();
    if denom <= 1e-12 {
        0.0
    } else {
        dot / denom
    }
}

const STOPWORDS: &[&str] = &[
    "the", "and", "for", "can", "you", "how", "what", "when", "where", "why", "who", "does",
    "did", "with", "this", "that", "from", "into", "have", "has", "had", "are", "was", "were",
    "will", "would", "could", "should", "there", "their", "about", "which", "your", "our", "its",
    "app", "koma", "studio", "kōma", "please", "help", "work", "working", "using", "use", "used",
    "como", "para", "com", "uma", "uns", "umas", "que", "posso", "fazer", "usar", "usando",
    "qual", "quais", "onde", "esta", "está", "estao", "estão", "isso", "isto", "aquilo", "nao",
    "não", "sim", "por", "porque", "sobre", "entre", "mais", "menos", "muito", "muita", "tenho",
    "tem", "aqui", "ali", "meu", "minha", "seu", "sua", "dos", "das", "nos", "nas", "pelo", "pela",
    "aplicativo", "programa", "consigo", "pode", "poderia", "queria", "quero", "saber",
];

pub fn extract_keywords(raw: &str) -> Vec<String> {
    let mut keywords = Vec::new();
    let mut seen = HashSet::new();

    let split_camel = split_identifier_tokens(raw);
    let combined = format!("{raw} {split_camel}");

    let mut current = String::new();
    for ch in combined.chars() {
        if ch.is_alphanumeric() || ch == '_' {
            current.push(ch);
        } else if !current.is_empty() {
            push_keyword(&current, &mut keywords, &mut seen);
            current.clear();
        }
    }
    if !current.is_empty() {
        push_keyword(&current, &mut keywords, &mut seen);
    }

    keywords.truncate(12);
    keywords
}

fn push_keyword(raw_tok: &str, out: &mut Vec<String>, seen: &mut HashSet<String>) {
    let lower = raw_tok.to_ascii_lowercase();
    if lower.chars().count() < 2 {
        return;
    }
    if STOPWORDS.contains(&lower.as_str()) {
        return;
    }
    if seen.insert(lower.clone()) {
        out.push(lower);
    }
}

fn format_fts_term(tok: &str) -> String {
    let escaped = tok.replace('"', "");
    if escaped.chars().count() >= 4 {
        format!("\"{escaped}\"*")
    } else {
        format!("\"{escaped}\"")
    }
}

pub fn build_strict_fts_query(keywords: &[String]) -> Option<String> {
    if keywords.len() < 2 {
        return None;
    }
    let terms: Vec<String> = keywords.iter().take(4).map(|k| format_fts_term(k)).collect();
    Some(terms.join(" AND "))
}

pub fn build_expanded_fts_query(keywords: &[String]) -> Option<String> {
    if keywords.is_empty() {
        return None;
    }

    let mut expanded: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for kw in keywords {
        if seen.insert(kw.clone()) {
            expanded.push(kw.clone());
        }
        for syn in domain_synonyms(kw) {
            let s = (*syn).to_string();
            if seen.insert(s.clone()) {
                expanded.push(s);
            }
        }
    }

    expanded.truncate(18);
    let terms: Vec<String> = expanded.iter().map(|t| format_fts_term(t)).collect();
    Some(terms.join(" OR "))
}

fn domain_synonyms(kw: &str) -> &'static [&'static str] {
    match kw {
        "location" | "directory" | "folder" | "path" | "pasta" | "diretorio" | "diretório"
        | "local" | "localizacao" | "localização" | "caminho" | "armazenamento" => {
            &["storage", "dir", "folder", "path", "root", "vault"]
        }
        "download" | "downloads" | "baixar" | "instalar" | "install" => {
            &["download", "install", "models", "storage"]
        }
        "model" | "models" | "modelo" | "modelos" => &["models", "vault", "manifest"],
        "clean" | "cleaner" | "limpar" | "limpeza" | "inpaint" | "inpainting" => {
            &["clean", "inpaint", "lama", "cleaner"]
        }
        "translate" | "translation" | "traduzir" | "traducao" | "tradução" => {
            &["translate", "translator", "ocr"]
        }
        "font" | "fonts" | "fonte" | "fontes" => &["font", "typography", "typeset"],
        "theme" | "tema" | "cor" | "cores" | "color" => &["theme", "noir", "classic", "accent"],
        "gpu" | "vram" | "cuda" | "amd" | "placa" => {
            &["vram", "cuda", "directml", "device", "offload"]
        }
        "update" | "updater" | "atualizar" | "atualizacao" | "atualização" | "version"
        | "versao" | "versão" => &["updater", "hotswap", "ota", "release", "changelog"],
        "shortcut" | "shortcuts" | "atalho" | "atalhos" | "hotkey" => &["shortcut", "keybind"],
        "setting" | "settings" | "config" | "configuracao" | "configuração" | "preferencias" => {
            &["settings", "config", "preferences"]
        }
        _ => &[],
    }
}
