use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use tracing::{debug, info, warn};

const MAX_IMAGE_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiShot {
    pub id: String,
    pub title: String,
    pub category: String,
    pub description: String,
    pub file: String,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default)]
    pub related_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGuide {
    pub id: String,
    pub title: String,
    pub summary: String,
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default)]
    pub shot_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiAtlasManifest {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub generated_at: String,
    #[serde(default)]
    pub theme: String,
    #[serde(default)]
    pub locale: String,
    #[serde(default)]
    pub shots: Vec<UiShot>,
    #[serde(default)]
    pub guides: Vec<UiGuide>,
}

fn default_schema_version() -> u32 {
    1
}

#[derive(Debug, Clone)]
pub struct AttachedUiShot {
    pub shot: UiShot,
    pub caption: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, Default)]
pub struct UiAtlasStats {
    pub enabled: bool,
    pub loaded: bool,
    pub shots_count: usize,
    pub guides_count: usize,
    pub version: Option<String>,
    pub dir_display: String,
}

#[derive(Default)]
struct LoadedAtlas {
    manifest: Option<UiAtlasManifest>,
    last_mtime: Option<SystemTime>,
}

pub struct UiAtlas {
    atlas_dir: PathBuf,
    enabled: bool,
    max_images: usize,
    inner: RwLock<LoadedAtlas>,
}

impl UiAtlas {
    pub fn new(atlas_dir: PathBuf, enabled: bool, max_images: usize) -> Self {
        let atlas = Self {
            atlas_dir,
            enabled,
            max_images: max_images.clamp(1, 6),
            inner: RwLock::new(LoadedAtlas::default()),
        };
        if enabled {
            atlas.reload_now();
        }
        atlas
    }

    pub fn max_images(&self) -> usize {
        self.max_images
    }

    pub fn reload_now(&self) -> UiAtlasStats {
        if !self.enabled {
            return self.stats();
        }
        let manifest_path = self.atlas_dir.join("manifest.json");
        let mtime = fs::metadata(&manifest_path).and_then(|m| m.modified()).ok();
        match fs::read_to_string(&manifest_path) {
            Ok(raw) => match serde_json::from_str::<UiAtlasManifest>(&raw) {
                Ok(manifest) => {
                    let shots = manifest.shots.len();
                    let guides = manifest.guides.len();
                    let ver = manifest.version.clone();
                    if let Ok(mut guard) = self.inner.write() {
                        guard.manifest = Some(manifest);
                        guard.last_mtime = mtime;
                    }
                    info!(
                        "Loaded KŌMA UI Atlas from {} (v{}, {} shots, {} guides)",
                        manifest_path.display(),
                        ver,
                        shots,
                        guides
                    );
                }
                Err(err) => {
                    warn!(
                        "Failed parsing UI Atlas manifest {}: {err}",
                        manifest_path.display()
                    );
                }
            },
            Err(err) => {
                debug!(
                    "UI Atlas manifest not found at {} ({err}); visual attachments disabled until generated",
                    manifest_path.display()
                );
            }
        }
        self.stats()
    }

    fn ensure_fresh(&self) {
        if !self.enabled {
            return;
        }
        let manifest_path = self.atlas_dir.join("manifest.json");
        let current_mtime = fs::metadata(&manifest_path).and_then(|m| m.modified()).ok();
        let needs_reload = self
            .inner
            .read()
            .map(|g| g.last_mtime != current_mtime || (g.manifest.is_none() && current_mtime.is_some()))
            .unwrap_or(false);
        if needs_reload {
            let _ = self.reload_now();
        }
    }

    pub fn stats(&self) -> UiAtlasStats {
        self.ensure_fresh();
        let guard = self.inner.read().ok();
        match guard.as_ref().and_then(|g| g.manifest.as_ref()) {
            Some(m) => UiAtlasStats {
                enabled: self.enabled,
                loaded: true,
                shots_count: m.shots.len(),
                guides_count: m.guides.len(),
                version: if m.version.is_empty() {
                    None
                } else {
                    Some(m.version.clone())
                },
                dir_display: self.atlas_dir.display().to_string(),
            },
            None => UiAtlasStats {
                enabled: self.enabled,
                loaded: false,
                shots_count: 0,
                guides_count: 0,
                version: None,
                dir_display: self.atlas_dir.display().to_string(),
            },
        }
    }

    pub fn has_shots(&self) -> bool {
        if !self.enabled {
            return false;
        }
        self.ensure_fresh();
        self.inner
            .read()
            .ok()
            .and_then(|g| g.manifest.as_ref().map(|m| !m.shots.is_empty()))
            .unwrap_or(false)
    }

    pub fn search_shots(
        &self,
        query: &str,
        category: Option<&str>,
        limit: usize,
    ) -> Vec<UiShot> {
        if !self.enabled {
            return Vec::new();
        }
        self.ensure_fresh();
        let Ok(guard) = self.inner.read() else {
            return Vec::new();
        };
        let Some(manifest) = guard.manifest.as_ref() else {
            return Vec::new();
        };

        let cat_filter = category
            .map(|c| c.trim().to_ascii_lowercase())
            .filter(|c| !c.is_empty());
        let q_norm = normalize_text(query);
        let tokens = expand_query_tokens(&q_norm);

        let mut scored: Vec<(f32, &UiShot)> = manifest
            .shots
            .iter()
            .filter(|s| {
                cat_filter
                    .as_deref()
                    .is_none_or(|c| s.category.to_ascii_lowercase() == c)
            })
            .map(|shot| (score_shot(shot, &q_norm, &tokens), shot))
            .filter(|(score, _)| *score > 0.0 || q_norm.is_empty())
            .collect();

        scored.sort_by(|a, b| b.0.total_cmp(&a.0));
        scored
            .into_iter()
            .take(limit.clamp(1, 20))
            .map(|(_, s)| s.clone())
            .collect()
    }

    pub fn match_guides(&self, query: &str, limit: usize) -> Vec<(f32, UiGuide)> {
        if !self.enabled {
            return Vec::new();
        }
        self.ensure_fresh();
        let Ok(guard) = self.inner.read() else {
            return Vec::new();
        };
        let Some(manifest) = guard.manifest.as_ref() else {
            return Vec::new();
        };

        let q_norm = normalize_text(query);
        let tokens = expand_query_tokens(&q_norm);
        if tokens.is_empty() {
            return Vec::new();
        }

        let mut scored: Vec<(f32, &UiGuide)> = manifest
            .guides
            .iter()
            .map(|guide| (score_guide(guide, &q_norm, &tokens), guide))
            .filter(|(score, _)| *score > 0.0)
            .collect();

        scored.sort_by(|a, b| b.0.total_cmp(&a.0));
        scored
            .into_iter()
            .take(limit.clamp(1, 10))
            .map(|(sc, g)| (sc, g.clone()))
            .collect()
    }

    /// Builds a compact, prompt-ready index of relevant step-by-step guides and
    /// individual UI screenshots so the LLM can attach exact images in order.
    pub fn build_prompt_catalog(&self, question: &str) -> Option<String> {
        if !self.enabled {
            return None;
        }
        self.ensure_fresh();
        let guard = self.inner.read().ok()?;
        let manifest = guard.manifest.as_ref()?;
        if manifest.shots.is_empty() {
            return None;
        }

        let q_norm = normalize_text(question);
        let tokens = expand_query_tokens(&q_norm);

        let mut guide_scores: Vec<(f32, &UiGuide)> = manifest
            .guides
            .iter()
            .map(|g| (score_guide(g, &q_norm, &tokens), g))
            .filter(|(s, _)| *s > 0.0)
            .collect();
        guide_scores.sort_by(|a, b| b.0.total_cmp(&a.0));

        let mut shot_scores: Vec<(f32, &UiShot)> = manifest
            .shots
            .iter()
            .map(|s| (score_shot(s, &q_norm, &tokens), s))
            .filter(|(sc, _)| *sc > 0.0)
            .collect();
        shot_scores.sort_by(|a, b| b.0.total_cmp(&a.0));

        let mut out = String::new();
        out.push_str(
            "You can attach real cropped KŌMA Studio UI screenshots to guide users step-by-step.\n\
            - Call `attach_ui_screenshots(shot_ids, captions?)` (or if tools aren't used, end your reply with `[UI_SHOTS:id1,id2,...]` on the last line) with **1 to 4** shot IDs in step-by-step order.\n\
            - Only attach screenshots when explaining WHERE to find a UI button/setting or HOW to perform a UI workflow. Skip screenshots for chitchat or backend-only questions.\n",
        );

        if !guide_scores.is_empty() {
            out.push_str("\nTop matching step-by-step visual guides:\n");
            for (_, g) in guide_scores.iter().take(3) {
                out.push_str(&format!(
                    "- **{}** (`{}`): {} -> steps: [{}]\n",
                    g.title,
                    g.id,
                    g.summary,
                    g.shot_ids
                        .iter()
                        .map(|id| format!("`{id}`"))
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
            }
        }

        if !shot_scores.is_empty() {
            out.push_str("\nMost relevant UI screenshots:\n");
            for (_, s) in shot_scores.iter().take(6) {
                out.push_str(&format!(
                    "- `{}` ({}): {}\n",
                    s.id, s.title, s.description
                ));
            }
        }

        // Compact directory of all available shot IDs grouped by category so
        // the LLM never hallucinates an ID and can always pick any valid screen.
        let mut by_cat: HashMap<&str, Vec<&str>> = HashMap::new();
        for shot in &manifest.shots {
            by_cat
                .entry(shot.category.as_str())
                .or_default()
                .push(shot.id.as_str());
        }
        let mut cats: Vec<&str> = by_cat.keys().copied().collect();
        cats.sort_unstable();

        out.push_str("\nAll available UI shot IDs by category (use `search_ui_screenshots` for details):\n");
        for cat in cats {
            if let Some(ids) = by_cat.get(cat) {
                out.push_str(&format!("- **{cat}**: {}\n", ids.join(", ")));
            }
        }

        Some(out)
    }

    /// Resolves and loads validated PNG/WebP bytes from disk for the selected
    /// shot IDs, preserving order, deduplicating, and enforcing path safety.
    pub fn resolve_attachments(
        &self,
        shot_ids: &[String],
        captions: &[String],
    ) -> Vec<AttachedUiShot> {
        if !self.enabled || shot_ids.is_empty() {
            return Vec::new();
        }
        self.ensure_fresh();
        let Ok(guard) = self.inner.read() else {
            return Vec::new();
        };
        let Some(manifest) = guard.manifest.as_ref() else {
            return Vec::new();
        };

        let Ok(canon_root) = self.atlas_dir.canonicalize() else {
            warn!(
                "UI Atlas directory does not exist: {}",
                self.atlas_dir.display()
            );
            return Vec::new();
        };

        let shots_by_id: HashMap<&str, &UiShot> = manifest
            .shots
            .iter()
            .map(|s| (s.id.as_str(), s))
            .collect();

        let mut seen = HashSet::new();
        let mut out = Vec::new();

        for (idx, raw_id) in shot_ids.iter().enumerate() {
            let id = raw_id.trim().trim_matches('`');
            if id.is_empty() || !seen.insert(id.to_string()) {
                continue;
            }
            let Some(&shot) = shots_by_id.get(id) else {
                debug!("Skipping unknown UI shot id `{id}`");
                continue;
            };
            if let Some(bytes) = load_safe_image(&canon_root, &shot.file) {
                let caption = captions
                    .get(idx)
                    .map(|c| c.trim())
                    .filter(|c| !c.is_empty())
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| shot.title.clone());
                out.push(AttachedUiShot {
                    shot: shot.clone(),
                    caption,
                    bytes,
                });
                if out.len() >= self.max_images {
                    break;
                }
            }
        }

        out
    }

    /// High-confidence deterministic fallback when the LLM did not call
    /// `attach_ui_screenshots` or emit `[UI_SHOTS:...]` on an explicit UI
    /// navigation / "where do I configure/download X" question.
    pub fn auto_select_for_question(
        &self,
        question: &str,
        intent: &str,
    ) -> Vec<AttachedUiShot> {
        if !self.enabled || intent == "chitchat" || intent == "external_help" {
            return Vec::new();
        }
        let q_norm = normalize_text(question);
        if !looks_like_ui_guidance_question(&q_norm, intent) {
            return Vec::new();
        }

        let guides = self.match_guides(question, 2);
        if let Some((top_score, guide)) = guides.first() {
            if *top_score >= 5.5 && !guide.shot_ids.is_empty() {
                debug!(
                    "UI Atlas auto-fallback matched guide `{}` (score={:.2})",
                    guide.id, top_score
                );
                return self.resolve_attachments(&guide.shot_ids, &[]);
            }
        }

        Vec::new()
    }
}

fn load_safe_image(canon_root: &Path, rel_file: &str) -> Option<Vec<u8>> {
    let norm = rel_file.replace('\\', "/");
    if norm.is_empty() || norm.starts_with('/') || norm.contains("..") {
        warn!("Rejected unsafe UI Atlas image path: {rel_file}");
        return None;
    }
    let lower = norm.to_ascii_lowercase();
    if !(lower.ends_with(".png") || lower.ends_with(".webp") || lower.ends_with(".jpg") || lower.ends_with(".jpeg")) {
        warn!("Rejected non-image UI Atlas file: {rel_file}");
        return None;
    }
    let full_path = canon_root.join(&norm);
    let Ok(canon_file) = full_path.canonicalize() else {
        warn!("UI Atlas image missing on disk: {}", full_path.display());
        return None;
    };
    if !canon_file.starts_with(canon_root) {
        warn!(
            "Rejected UI Atlas image escaping root: {}",
            canon_file.display()
        );
        return None;
    }
    let Ok(meta) = fs::metadata(&canon_file) else {
        return None;
    };
    if meta.len() == 0 || meta.len() > MAX_IMAGE_BYTES {
        warn!(
            "Skipped UI Atlas image {} (size={} bytes out of bounds)",
            canon_file.display(),
            meta.len()
        );
        return None;
    }
    fs::read(&canon_file).ok()
}

/// Extracts and removes `[UI_SHOTS:id1,id2,...]` markers from an LLM answer.
pub fn extract_ui_shots_marker(raw: &str) -> (String, Vec<String>) {
    const PREFIX: &str = "[UI_SHOTS:";
    let mut cleaned = raw.to_string();
    let mut ids = Vec::new();
    let mut seen = HashSet::new();

    while let Some(start) = cleaned.find(PREFIX) {
        let Some(rel_end) = cleaned[start..].find(']') else {
            break;
        };
        let end = start + rel_end + 1;
        let inner = &cleaned[start + PREFIX.len()..end - 1];
        for part in inner.split([',', ';', '|']) {
            let trimmed = part.trim().trim_matches('`');
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                ids.push(trimmed.to_string());
            }
        }
        cleaned.replace_range(start..end, "");
    }

    (cleaned.trim().to_string(), ids)
}

/// Formats a compact Discord subtext legend naming the attached step-by-step screenshots.
pub fn format_visual_guide_subtext(shots: &[AttachedUiShot]) -> Option<String> {
    if shots.is_empty() {
        return None;
    }
    let items: Vec<String> = shots
        .iter()
        .enumerate()
        .map(|(i, s)| format!("{}. {}", i + 1, s.caption))
        .collect();
    Some(format!("-# Visual guide: {}", items.join(" · ")))
}

fn looks_like_ui_guidance_question(q_norm: &str, intent: &str) -> bool {
    let nav_cues = [
        "where",
        "how do i",
        "how to",
        "how can i",
        "find",
        "open",
        "configure",
        "config",
        "setup",
        "set up",
        "download",
        "install",
        "change",
        "switch",
        "enable",
        "disable",
        "export",
        "import",
        "onde",
        "aonde",
        "como",
        "configuro",
        "configurar",
        "baixo",
        "baixar",
        "instalo",
        "instalar",
        "mudo",
        "mudar",
        "trocar",
        "abrir",
        "abro",
        "acho",
        "encontro",
        "encontrar",
        "exportar",
        "exporto",
        "importar",
        "importo",
        "ativar",
        "desativar",
        "botao",
        "menu",
        "aba",
        "pasta",
        "atalho",
        "tema",
        "idioma",
        "modelo",
        "modelos",
        "settings",
        "button",
        "tab",
        "sidebar",
        "folder",
    ];
    let has_cue = nav_cues.iter().any(|cue| q_norm.contains(cue));
    has_cue && matches!(intent, "how_to" | "feature_inquiry")
}

fn normalize_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        let mapped = match ch {
            'á' | 'à' | 'ã' | 'â' | 'ä' | 'Á' | 'À' | 'Ã' | 'Â' | 'Ä' => 'a',
            'é' | 'è' | 'ê' | 'ë' | 'É' | 'È' | 'Ê' | 'Ë' => 'e',
            'í' | 'ì' | 'î' | 'ï' | 'Í' | 'Ì' | 'Î' | 'Ï' => 'i',
            'ó' | 'ò' | 'õ' | 'ô' | 'ö' | 'ō' | 'Ó' | 'Ò' | 'Õ' | 'Ô' | 'Ö' | 'Ō' => 'o',
            'ú' | 'ù' | 'û' | 'ü' | 'Ú' | 'Ù' | 'Û' | 'Ü' => 'u',
            'ç' | 'Ç' => 'c',
            'ñ' | 'Ñ' => 'n',
            other => other.to_ascii_lowercase(),
        };
        if mapped.is_ascii_alphanumeric() || mapped == '-' || mapped == '_' {
            out.push(mapped);
        } else {
            out.push(' ');
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn expand_query_tokens(q_norm: &str) -> Vec<String> {
    const STOP: &[&str] = &[
        "the", "and", "for", "can", "you", "how", "what", "when", "where", "why", "who",
        "with", "this", "that", "from", "into", "koma", "studio", "como", "para", "com",
        "uma", "que", "posso", "fazer", "usar", "onde", "aonde", "aqui", "meu", "minha",
        "dos", "das", "nos", "nas", "por", "nao", "sim", "eu", "do", "da", "de", "no",
        "na", "os", "as", "um", "em", "to", "in", "on", "of", "is", "it", "my", "do",
    ];

    let mut out = Vec::new();
    let mut seen = HashSet::new();

    for raw in q_norm.split_whitespace() {
        for piece in raw.split(['-', '_']) {
            if piece.len() < 2 || STOP.contains(&piece) {
                continue;
            }
            if seen.insert(piece.to_string()) {
                out.push(piece.to_string());
            }
            for syn in ui_domain_synonyms(piece) {
                if seen.insert((*syn).to_string()) {
                    out.push((*syn).to_string());
                }
            }
        }
    }
    out
}

fn ui_domain_synonyms(tok: &str) -> &'static [&'static str] {
    match tok {
        "modelo" | "modelos" | "model" | "models" => &["model", "models", "vault", "manage"],
        "baixo" | "baixar" | "download" | "downloads" | "instalo" | "instalar" | "install" => {
            &["download", "install", "models"]
        }
        "configuro" | "configurar" | "configuracao" | "configuracoes" | "settings" | "preferencias" => {
            &["settings", "configure"]
        }
        "pasta" | "diretorio" | "caminho" | "local" | "localizacao" | "folder" | "path" => {
            &["storage", "folder", "path"]
        }
        "tema" | "theme" | "escuro" | "claro" | "cor" | "cores" => &["theme", "noir", "dark", "accent"],
        "idioma" | "lingua" | "portugues" | "ingles" | "language" => &["language", "locale"],
        "exporto" | "exportar" | "export" | "salvar" | "salvo" => &["export", "download", "psd"],
        "importo" | "importar" | "adicionar" | "carregar" | "upload" => &["import", "upload", "dropzone"],
        "atalho" | "atalhos" | "teclado" | "hotkey" | "keybind" | "shortcut" | "shortcuts" => {
            &["shortcut", "shortcuts", "keyboard"]
        }
        "limpar" | "limpeza" | "clean" | "cleaner" | "inpaint" | "inpainting" | "pincel" => {
            &["cleaner", "inpainting", "brush"]
        }
        "traduzir" | "traducao" | "tradutor" | "translate" | "translator" => {
            &["translator", "translation"]
        }
        "fonte" | "fontes" | "tipografia" | "texto" | "typeset" | "typesetter" => {
            &["typesetter", "typographer", "font"]
        }
        "atualizar" | "atualizacao" | "update" | "updates" | "beta" => {
            &["updates", "runtime", "beta"]
        }
        "gpu" | "vram" | "cuda" | "amd" | "nvidia" | "directml" | "sidecar" | "python" => {
            &["runtime", "gpu", "cuda", "performance"]
        }
        "chave" | "api" | "gemini" | "groq" | "openrouter" | "ollama" | "byok" | "gratis" | "gratuito" => {
            &["cloud", "api", "free", "providers"]
        }
        "juntar" | "unir" | "costurar" | "stitch" => &["stitch", "webtoon", "utilities"],
        "cortar" | "fatiar" | "dividir" | "split" => &["split", "webtoon", "utilities"],
        "melhorar" | "upscale" | "upscaler" | "enhance" | "qualidade" => {
            &["enhance", "upscale", "utilities"]
        }
        "otimizar" | "comprimir" | "optimizer" => &["optimizer", "utilities"],
        "marca" | "dagua" | "watermark" => &["watermark", "utilities"],
        "lento" | "memoria" | "cache" | "desempenho" | "performance" => {
            &["performance", "cache", "threads"]
        }
        _ => &[],
    }
}

fn score_guide(guide: &UiGuide, q_norm: &str, tokens: &[String]) -> f32 {
    let mut score = 0.0_f32;
    let title_norm = normalize_text(&guide.title);
    let summary_norm = normalize_text(&guide.summary);

    for kw in &guide.keywords {
        let kw_norm = normalize_text(kw);
        if kw_norm.is_empty() {
            continue;
        }
        if q_norm.contains(&kw_norm) {
            score += if kw_norm.contains(' ') { 5.5 } else { 3.0 };
        } else {
            let kw_tokens: Vec<&str> = kw_norm.split_whitespace().collect();
            let hits = kw_tokens
                .iter()
                .filter(|kt| tokens.iter().any(|t| t == *kt))
                .count();
            if hits > 0 {
                score += (hits as f32) * 1.4;
            }
        }
    }

    for tok in tokens {
        if title_norm.contains(tok.as_str()) {
            score += 1.2;
        }
        if summary_norm.contains(tok.as_str()) {
            score += 0.6;
        }
    }

    score
}

fn score_shot(shot: &UiShot, q_norm: &str, tokens: &[String]) -> f32 {
    let mut score = 0.0_f32;
    let title_norm = normalize_text(&shot.title);
    let desc_norm = normalize_text(&shot.description);
    let id_norm = normalize_text(&shot.id);
    let cat_norm = normalize_text(&shot.category);

    for kw in &shot.keywords {
        let kw_norm = normalize_text(kw);
        if kw_norm.is_empty() {
            continue;
        }
        if q_norm.contains(&kw_norm) {
            score += if kw_norm.contains(' ') { 4.5 } else { 2.5 };
        } else {
            for kt in kw_norm.split_whitespace() {
                if tokens.iter().any(|t| t == kt) {
                    score += 1.1;
                }
            }
        }
    }

    for tok in tokens {
        if id_norm.contains(tok.as_str()) {
            score += 1.5;
        }
        if title_norm.contains(tok.as_str()) {
            score += 1.2;
        }
        if cat_norm == *tok {
            score += 1.0;
        }
        if desc_norm.contains(tok.as_str()) {
            score += 0.5;
        }
    }

    score
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_atlas_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("koma-ui-atlas-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("images")).unwrap();
        // Minimal 1x1 PNG header bytes
        let fake_png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
        fs::write(dir.join("images/aio-sidebar-manage-models.png"), &fake_png).unwrap();
        fs::write(dir.join("images/model-manager-modal.png"), &fake_png).unwrap();
        fs::write(dir.join("images/model-card-install.png"), &fake_png).unwrap();

        let manifest = serde_json::json!({
            "schemaVersion": 1,
            "version": "1.9.1",
            "generatedAt": "2026-12-20T00:00:00Z",
            "theme": "noir-dark",
            "locale": "en",
            "shots": [
                {
                    "id": "aio-sidebar-manage-models",
                    "title": "Step 1: Manage Models button in right sidebar",
                    "category": "models",
                    "description": "Right AIO sidebar highlighting the Models button.",
                    "file": "images/aio-sidebar-manage-models.png",
                    "width": 600,
                    "height": 400,
                    "keywords": ["manage models", "gerenciar modelos", "baixar modelos"]
                },
                {
                    "id": "model-manager-modal",
                    "title": "Step 2: Model Vault open",
                    "category": "models",
                    "description": "Model Manager modal open.",
                    "file": "images/model-manager-modal.png",
                    "width": 1200,
                    "height": 800,
                    "keywords": ["model vault", "model manager", "gerenciador de modelos"]
                },
                {
                    "id": "model-card-install",
                    "title": "Step 3: Model card and Install button",
                    "category": "models",
                    "description": "Model card with Install button highlighted.",
                    "file": "images/model-card-install.png",
                    "width": 600,
                    "height": 300,
                    "keywords": ["install model", "instalar modelo", "baixar modelo"]
                }
            ],
            "guides": [
                {
                    "id": "download-models",
                    "title": "How to Configure and Download AI Models",
                    "summary": "Open Manage Models in the right sidebar, browse Model Vault, and click Install.",
                    "keywords": ["baixar modelos", "configurar modelos", "download models", "install model", "aonde baixo"],
                    "shotIds": ["aio-sidebar-manage-models", "model-manager-modal", "model-card-install"]
                }
            ]
        });
        fs::write(
            dir.join("manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
        dir
    }

    #[test]
    fn matches_portuguese_model_download_question_to_ordered_steps() {
        let dir = sample_atlas_dir();
        let atlas = UiAtlas::new(dir.clone(), true, 4);

        let attached = atlas.auto_select_for_question(
            "koma, aonde eu configuro e baixo os modelos?",
            "how_to",
        );
        assert_eq!(attached.len(), 3);
        assert_eq!(attached[0].shot.id, "aio-sidebar-manage-models");
        assert_eq!(attached[1].shot.id, "model-manager-modal");
        assert_eq!(attached[2].shot.id, "model-card-install");

        // Chitchat must never auto-attach images.
        assert!(atlas.auto_select_for_question("oi tudo bem", "chitchat").is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn extracts_and_strips_ui_shots_marker() {
        let raw = "Click Models in the right sidebar.\n\n[UI_SHOTS:aio-sidebar-manage-models, model-manager-modal, model-card-install]";
        let (cleaned, ids) = extract_ui_shots_marker(raw);
        assert_eq!(cleaned, "Click Models in the right sidebar.");
        assert_eq!(
            ids,
            vec![
                "aio-sidebar-manage-models",
                "model-manager-modal",
                "model-card-install"
            ]
        );
    }

    #[test]
    fn blocks_path_traversal_and_non_images() {
        let dir = sample_atlas_dir();
        let canon = dir.canonicalize().unwrap();
        assert!(load_safe_image(&canon, "../../.env").is_none());
        assert!(load_safe_image(&canon, "manifest.json").is_none());
        assert!(load_safe_image(&canon, "images/model-card-install.png").is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn real_ui_atlas_manifest_loads_all_shots_and_resolves_guides() {
        let atlas_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("ui-atlas");
        if !atlas_dir.join("manifest.json").exists() {
            return;
        }
        let atlas = UiAtlas::new(atlas_dir, true, 4);
        let stats = atlas.stats();
        assert!(stats.loaded);
        assert!(stats.shots_count >= 30, "expected >=30 shots, got {}", stats.shots_count);
        assert!(stats.guides_count >= 10, "expected >=10 guides, got {}", stats.guides_count);

        // Exact user example: Portuguese model download question -> 3 ordered PNGs
        let model_steps = atlas.auto_select_for_question(
            "koma, aonde eu configuro e baixo os modelos?",
            "how_to",
        );
        assert_eq!(model_steps.len(), 3);
        assert_eq!(model_steps[0].shot.id, "aio-sidebar-manage-models");
        assert_eq!(model_steps[1].shot.id, "model-manager-modal");
        assert_eq!(model_steps[2].shot.id, "model-card-install");
        for step in &model_steps {
            assert!(step.bytes.starts_with(b"\x89PNG\r\n\x1a\n"), "valid PNG header expected");
        }

        // Model storage folder question
        let storage_steps = atlas.auto_select_for_question(
            "como mudar a pasta onde os modelos ficam salvos?",
            "how_to",
        );
        assert!(storage_steps.iter().any(|s| s.shot.id == "model-manager-storage-folder"));

        // PSD export question
        let export_steps = atlas.auto_select_for_question(
            "how do I export layered PSD?",
            "how_to",
        );
        assert!(export_steps.iter().any(|s| s.shot.id == "topbar-download-psd"));
    }
}
