use std::time::Duration;

use anyhow::{Context, Result};
use base64::Engine as _;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, USER_AGENT};
use reqwest::Client;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone)]
pub struct ExistingIssue {
    pub number: u64,
    pub title: String,
    pub html_url: String,
    pub state: String,
    pub is_pr: bool,
}

#[derive(Debug, Clone)]
pub struct CreatedGitHubItem {
    pub number: u64,
    pub html_url: String,
    pub branch_name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ReleaseAuthor {
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ReleaseAsset {
    pub name: String,
    pub size: u64,
    pub browser_download_url: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GitHubRelease {
    pub id: u64,
    pub tag_name: String,
    pub name: Option<String>,
    pub body: Option<String>,
    pub html_url: String,
    pub draft: bool,
    pub prerelease: bool,
    pub published_at: Option<String>,
    pub created_at: Option<String>,
    pub author: Option<ReleaseAuthor>,
    #[serde(default)]
    pub assets: Vec<ReleaseAsset>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CreateGitHubReleaseRequest<'a> {
    pub tag_name: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_commitish: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<&'a str>,
    pub draft: bool,
    pub prerelease: bool,
    pub generate_release_notes: bool,
}

#[derive(Debug, Clone)]
pub struct GitHubClient {
    http: Client,
    owner: String,
    repo: String,
    base_branch: String,
    configured: bool,
}

#[derive(Deserialize)]
struct SearchIssuesResponse {
    items: Vec<SearchIssueItem>,
}

#[derive(Deserialize)]
struct SearchIssueItem {
    number: u64,
    title: String,
    html_url: String,
    state: String,
    pull_request: Option<serde_json::Value>,
}

#[derive(Serialize)]
struct CreateIssueBody<'a> {
    title: &'a str,
    body: &'a str,
    labels: &'a [String],
}

#[derive(Deserialize)]
struct CreatedIssueResponse {
    number: u64,
    html_url: String,
}

#[derive(Deserialize)]
struct GitRefResponse {
    object: GitRefObject,
}

#[derive(Deserialize)]
struct GitRefObject {
    sha: String,
}

#[derive(Deserialize)]
struct ContentFileResponse {
    sha: String,
}

#[derive(Serialize)]
struct CreateRefBody<'a> {
    #[serde(rename = "ref")]
    ref_name: &'a str,
    sha: &'a str,
}

#[derive(Serialize)]
struct UpdateFileBody<'a> {
    message: &'a str,
    content: &'a str,
    branch: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha: Option<&'a str>,
}

#[derive(Serialize)]
struct CreatePullBody<'a> {
    title: &'a str,
    head: &'a str,
    base: &'a str,
    body: &'a str,
    draft: bool,
}

impl GitHubClient {
    pub fn new(
        token: Option<String>,
        owner: String,
        repo: String,
        base_branch: String,
    ) -> Result<Self> {
        let mut headers = HeaderMap::new();
        headers.insert(
            USER_AGENT,
            HeaderValue::from_static("koma-discord-support-bot/0.1"),
        );
        headers.insert(
            ACCEPT,
            HeaderValue::from_static("application/vnd.github+json"),
        );
        headers.insert(
            "X-GitHub-Api-Version",
            HeaderValue::from_static("2022-11-28"),
        );

        let configured = if let Some(tok) = token.as_ref().filter(|t| !t.trim().is_empty()) {
            let value = HeaderValue::from_str(&format!("Bearer {}", tok.trim()))
                .context("GITHUB_TOKEN contains invalid header characters")?;
            headers.insert(AUTHORIZATION, value);
            true
        } else {
            false
        };

        let http = Client::builder()
            .default_headers(headers)
            .timeout(Duration::from_secs(25))
            .build()
            .context("failed building GitHub HTTP client")?;

        Ok(Self {
            http,
            owner,
            repo,
            base_branch,
            configured,
        })
    }

    pub fn is_configured(&self) -> bool {
        self.configured
    }

    pub fn repo_slug(&self) -> String {
        format!("{}/{}", self.owner, self.repo)
    }

    pub fn repo_url(&self) -> String {
        format!("https://github.com/{}/{}", self.owner, self.repo)
    }

    pub async fn fetch_latest_release(&self) -> Result<Option<GitHubRelease>> {
        let url = format!(
            "https://api.github.com/repos/{}/{}/releases/latest",
            self.owner, self.repo
        );
        let resp = self.http.get(&url).send().await?;
        let status = resp.status();
        if status == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let text = resp.text().await?;
        if !status.is_success() {
            anyhow::bail!("GitHub latest release fetch failed ({status}): {text}");
        }
        let release: GitHubRelease = serde_json::from_str(&text)?;
        Ok(Some(release))
    }

    pub async fn fetch_releases(&self, limit: usize) -> Result<Vec<GitHubRelease>> {
        let per_page = limit.clamp(1, 25);
        let url = format!(
            "https://api.github.com/repos/{}/{}/releases?per_page={per_page}",
            self.owner, self.repo
        );
        let resp = self.http.get(&url).send().await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            anyhow::bail!("GitHub releases list failed ({status}): {text}");
        }
        let releases: Vec<GitHubRelease> = serde_json::from_str(&text)?;
        Ok(releases)
    }

    pub async fn fetch_release_by_tag(&self, tag: &str) -> Result<Option<GitHubRelease>> {
        let clean = tag.trim();
        if clean.is_empty() {
            return Ok(None);
        }
        let url = format!(
            "https://api.github.com/repos/{}/{}/releases/tags/{}",
            self.owner, self.repo, clean
        );
        let resp = self.http.get(&url).send().await?;
        let status = resp.status();
        if status == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let text = resp.text().await?;
        if !status.is_success() {
            anyhow::bail!("GitHub release lookup for `{clean}` failed ({status}): {text}");
        }
        let release: GitHubRelease = serde_json::from_str(&text)?;
        Ok(Some(release))
    }

    pub async fn create_release(
        &self,
        req: &CreateGitHubReleaseRequest<'_>,
    ) -> Result<GitHubRelease> {
        if !self.configured {
            anyhow::bail!("GITHUB_TOKEN is not configured on the bot");
        }
        let url = format!(
            "https://api.github.com/repos/{}/{}/releases",
            self.owner, self.repo
        );
        let resp = self.http.post(&url).json(req).send().await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            anyhow::bail!("GitHub release creation failed ({status}): {text}");
        }
        let created: GitHubRelease = serde_json::from_str(&text)?;
        Ok(created)
    }

    pub async fn check_auth(&self) -> Result<String> {
        if !self.configured {
            anyhow::bail!("GITHUB_TOKEN not configured");
        }
        #[derive(Deserialize)]
        struct UserResp {
            login: String,
        }
        let resp = self.http.get("https://api.github.com/user").send().await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            anyhow::bail!("GitHub auth failed ({status}): {text}");
        }
        let parsed: UserResp = serde_json::from_str(&text)?;
        Ok(parsed.login)
    }

    pub fn build_prefilled_issue_url(&self, title: &str, body: &str, labels: &[String]) -> String {
        let base = format!("https://github.com/{}/{}/issues/new", self.owner, self.repo);
        let truncated_body: String = body.chars().take(1200).collect();
        let mut params = vec![("title", title.to_string()), ("body", truncated_body)];
        let clean_labels: Vec<String> = labels
            .iter()
            .map(|l| l.trim().to_ascii_lowercase())
            .filter(|l| !l.is_empty())
            .take(5)
            .collect();
        if !clean_labels.is_empty() {
            params.push(("labels", clean_labels.join(",")));
        }
        url::Url::parse_with_params(&base, &params)
            .map(|u| u.to_string())
            .unwrap_or(base)
    }

    pub async fn search_similar_issues(&self, query: &str) -> Result<Vec<ExistingIssue>> {
        let terms: Vec<&str> = query
            .split_whitespace()
            .filter(|w| w.len() >= 3)
            .take(6)
            .collect();
        if terms.is_empty() {
            return Ok(Vec::new());
        }

        let q = format!("{} repo:{}/{}", terms.join(" "), self.owner, self.repo);
        let url = url::Url::parse_with_params(
            "https://api.github.com/search/issues",
            &[("q", q.as_str()), ("per_page", "5")],
        )?;

        let resp = self.http.get(url).send().await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            anyhow::bail!("GitHub search failed ({status}): {text}");
        }

        let parsed: SearchIssuesResponse = resp.json().await?;
        Ok(parsed
            .items
            .into_iter()
            .map(|item| ExistingIssue {
                number: item.number,
                title: item.title,
                html_url: item.html_url,
                state: item.state,
                is_pr: item.pull_request.is_some(),
            })
            .collect())
    }

    pub async fn create_issue(
        &self,
        title: &str,
        body: &str,
        labels: &[String],
    ) -> Result<CreatedGitHubItem> {
        if !self.configured {
            anyhow::bail!("GITHUB_TOKEN is not configured on the bot");
        }

        let endpoint = format!(
            "https://api.github.com/repos/{}/{}/issues",
            self.owner, self.repo
        );
        let clean_labels: Vec<String> = labels
            .iter()
            .map(|l| l.trim().to_ascii_lowercase())
            .filter(|l| !l.is_empty())
            .take(5)
            .collect();
        let payload = CreateIssueBody {
            title,
            body,
            labels: &clean_labels,
        };

        let resp = self.http.post(&endpoint).json(&payload).send().await?;
        let status = resp.status();
        let text = resp.text().await?;

        if status == reqwest::StatusCode::UNPROCESSABLE_ENTITY && !clean_labels.is_empty() {
            let fallback_payload = CreateIssueBody {
                title,
                body,
                labels: &[],
            };
            let retry_resp = self
                .http
                .post(&endpoint)
                .json(&fallback_payload)
                .send()
                .await?;
            let retry_status = retry_resp.status();
            let retry_text = retry_resp.text().await?;
            if !retry_status.is_success() {
                anyhow::bail!("GitHub issue creation failed ({retry_status}): {retry_text}");
            }
            let created: CreatedIssueResponse = serde_json::from_str(&retry_text)?;
            return Ok(CreatedGitHubItem {
                number: created.number,
                html_url: created.html_url,
                branch_name: None,
            });
        }

        if !status.is_success() {
            anyhow::bail!("GitHub issue creation failed ({status}): {text}");
        }

        let created: CreatedIssueResponse = serde_json::from_str(&text)?;
        Ok(CreatedGitHubItem {
            number: created.number,
            html_url: created.html_url,
            branch_name: None,
        })
    }

    pub async fn create_draft_pr(
        &self,
        proposal_id: &str,
        title: &str,
        body: &str,
        target_file: Option<&str>,
        file_content: Option<&str>,
    ) -> Result<CreatedGitHubItem> {
        if !self.configured {
            anyhow::bail!("GITHUB_TOKEN is not configured on the bot");
        }

        let short_id = proposal_short_id(proposal_id);
        let slug = normalized_draft_pr_slug(&slugify(title));
        let branch_name = format!("bot/{slug}-{short_id}");
        if !is_safe_branch_name(&branch_name) {
            anyhow::bail!("refusing unsafe draft PR branch name `{branch_name}`");
        }
        let (commit_path, commit_content) =
            resolve_draft_pr_commit(target_file, file_content, title, body, &slug, &short_id)?;

        let base_ref_url = format!(
            "https://api.github.com/repos/{}/{}/git/ref/heads/{}",
            self.owner, self.repo, self.base_branch
        );
        let ref_resp = self.http.get(&base_ref_url).send().await?;
        let ref_status = ref_resp.status();
        let ref_text = ref_resp.text().await?;
        if !ref_status.is_success() {
            anyhow::bail!("failed fetching base branch ref ({ref_status}): {ref_text}");
        }
        let base_ref: GitRefResponse = serde_json::from_str(&ref_text)?;

        let create_ref_url = format!(
            "https://api.github.com/repos/{}/{}/git/refs",
            self.owner, self.repo
        );
        let full_ref = format!("refs/heads/{branch_name}");
        let ref_payload = CreateRefBody {
            ref_name: &full_ref,
            sha: &base_ref.object.sha,
        };
        let branch_resp = self
            .http
            .post(&create_ref_url)
            .json(&ref_payload)
            .send()
            .await?;
        let branch_status = branch_resp.status();
        if !branch_status.is_success() {
            let err_text = branch_resp.text().await.unwrap_or_default();
            anyhow::bail!("failed creating draft PR branch ({branch_status}): {err_text}");
        }

        let pr_text = match self
            .commit_file_and_request_draft_pr(
                &branch_name,
                &commit_path,
                &commit_content,
                title,
                body,
            )
            .await
        {
            Ok(text) => text,
            Err(err) => {
                if let Err(cleanup_err) = self.delete_branch_ref(&branch_name).await {
                    tracing::warn!(
                        "failed cleaning up orphaned draft PR branch `{branch_name}`: {cleanup_err:#}"
                    );
                }
                return Err(err);
            }
        };

        let created: CreatedIssueResponse = serde_json::from_str(&pr_text)?;
        Ok(CreatedGitHubItem {
            number: created.number,
            html_url: created.html_url,
            branch_name: Some(branch_name),
        })
    }

    async fn commit_file_and_request_draft_pr(
        &self,
        branch_name: &str,
        commit_path: &str,
        commit_content: &str,
        title: &str,
        body: &str,
    ) -> Result<String> {
        let existing_sha = self
            .fetch_file_sha(commit_path, branch_name)
            .await
            .unwrap_or(None);

        let encoded_path = encode_github_contents_path(commit_path);
        let contents_url = format!(
            "https://api.github.com/repos/{}/{}/contents/{encoded_path}",
            self.owner, self.repo
        );
        let encoded = base64::engine::general_purpose::STANDARD.encode(commit_content.as_bytes());
        let commit_msg = format!("docs(bot): draft proposal - {title}");
        let update_payload = UpdateFileBody {
            message: &commit_msg,
            content: &encoded,
            branch: branch_name,
            sha: existing_sha.as_deref(),
        };

        let put_resp = self
            .http
            .put(&contents_url)
            .json(&update_payload)
            .send()
            .await?;
        if !put_resp.status().is_success() {
            let st = put_resp.status();
            let err_text = put_resp.text().await.unwrap_or_default();
            anyhow::bail!("failed committing proposal file on branch ({st}): {err_text}");
        }

        let pulls_url = format!(
            "https://api.github.com/repos/{}/{}/pulls",
            self.owner, self.repo
        );
        let pull_payload = CreatePullBody {
            title,
            head: branch_name,
            base: &self.base_branch,
            body,
            draft: true,
        };

        let pr_resp = self
            .http
            .post(&pulls_url)
            .json(&pull_payload)
            .send()
            .await?;
        let pr_status = pr_resp.status();
        let pr_text = pr_resp.text().await?;
        if !pr_status.is_success() {
            anyhow::bail!("GitHub draft PR creation failed ({pr_status}): {pr_text}");
        }

        Ok(pr_text)
    }

    async fn delete_branch_ref(&self, branch_name: &str) -> Result<()> {
        if !is_safe_branch_name(branch_name) {
            anyhow::bail!("refusing to delete unsafe branch ref `{branch_name}`");
        }
        let encoded_branch = encode_github_contents_path(branch_name);
        let url = format!(
            "https://api.github.com/repos/{}/{}/git/refs/heads/{encoded_branch}",
            self.owner, self.repo
        );
        let resp = self.http.delete(&url).send().await?;
        let status = resp.status();
        if !status.is_success() && status != reqwest::StatusCode::NOT_FOUND {
            let text = resp.text().await.unwrap_or_default();
            anyhow::bail!("GitHub branch cleanup failed ({status}): {text}");
        }
        Ok(())
    }

    async fn fetch_file_sha(&self, path: &str, branch: &str) -> Result<Option<String>> {
        let encoded_path = encode_github_contents_path(path);
        let base_url = format!(
            "https://api.github.com/repos/{}/{}/contents/{encoded_path}",
            self.owner, self.repo
        );
        let url = url::Url::parse_with_params(&base_url, &[("ref", branch)])?;
        let resp = self.http.get(url).send().await?;
        if resp.status().is_success() {
            let parsed: ContentFileResponse = resp.json().await?;
            Ok(Some(parsed.sha))
        } else {
            Ok(None)
        }
    }
}

pub(crate) fn sanitize_draft_pr_target_path(target_file: &str) -> Option<String> {
    if target_file.is_empty()
        || target_file.chars().any(|ch| {
            ch.is_control()
                || matches!(
                    ch,
                    '\\' | '?' | '#' | '%' | ':' | '<' | '>' | '"' | '|' | '*'
                )
        })
    {
        return None;
    }

    let mut segments = Vec::new();
    for segment in target_file.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || segment.starts_with('.')
            || segment.ends_with('.')
            || segment.chars().any(char::is_whitespace)
        {
            return None;
        }
        segments.push(segment);
    }

    if segments.first().copied() != Some("docs") || segments.len() < 2 {
        return None;
    }

    let file_name = segments.last().copied()?;
    let extension_ok = [".md", ".mdx", ".txt"].iter().any(|extension| {
        file_name.ends_with(extension) && file_name.len() > extension.len()
    });
    if !extension_ok {
        return None;
    }

    Some(segments.join("/"))
}

pub(crate) fn encode_github_contents_path(path: &str) -> String {
    path.split('/').map(percent_encode_segment).collect::<Vec<_>>().join("/")
}

fn normalized_draft_pr_slug(slug: &str) -> String {
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        "proposal".to_string()
    } else {
        trimmed.to_string()
    }
}

fn resolve_draft_pr_commit(
    target_file: Option<&str>,
    file_content: Option<&str>,
    title: &str,
    body: &str,
    slug: &str,
    short_id: &str,
) -> Result<(String, String)> {
    let custom_path = match target_file.map(str::trim).filter(|raw| !raw.is_empty()) {
        Some(raw) => Some(sanitize_draft_pr_target_path(raw).ok_or_else(|| {
            anyhow::anyhow!(
                "refusing draft PR file path `{raw}`: only files under docs/ with a .md, .mdx, or .txt extension are allowed"
            )
        })?),
        None => None,
    };

    let safe_slug = normalized_draft_pr_slug(slug);
    let (path, content) = match (custom_path, file_content) {
        (Some(path), Some(patch)) if !patch.trim().is_empty() => (path, patch.to_string()),
        _ => (
            format!("docs/proposals/{safe_slug}-{short_id}.md"),
            format!("# {title}\n\n{body}\n"),
        ),
    };

    match sanitize_draft_pr_target_path(&path) {
        Some(clean) if clean == path => Ok((path, content)),
        _ => anyhow::bail!(
            "refusing draft PR file path `{path}`: only files under docs/ with a .md, .mdx, or .txt extension are allowed"
        ),
    }
}

fn proposal_short_id(proposal_id: &str) -> String {
    let mut short_id: String = proposal_id
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .take(8)
        .collect();
    if short_id.is_empty() {
        short_id.push_str("proposal");
    }
    short_id
}

fn is_safe_branch_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains("//")
        && !name.contains("..")
        && !name.starts_with('/')
        && !name.ends_with('/')
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'/'))
}

fn percent_encode_segment(segment: &str) -> String {
    let mut encoded = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(byte as char);
        } else {
            const HEX: &[u8; 16] = b"0123456789ABCDEF";
            encoded.push('%');
            encoded.push(HEX[(byte >> 4) as usize] as char);
            encoded.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    encoded
}

pub fn slugify(title: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in title.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 36 {
            break;
        }
    }
    out.trim_matches('-').to_string()
}

#[cfg(test)]
mod tests {
    use super::{
        encode_github_contents_path, is_safe_branch_name, normalized_draft_pr_slug,
        proposal_short_id, resolve_draft_pr_commit, sanitize_draft_pr_target_path, slugify,
    };

    #[test]
    fn generates_safe_branch_slugs() {
        assert_eq!(
            slugify("fix(ui): Noir accent RGB picker & scrollbar!"),
            "fix-ui-noir-accent-rgb-picker-scroll"
        );
    }

    #[test]
    fn draft_pr_target_path_allowlist() {
        assert_eq!(
            sanitize_draft_pr_target_path("docs/proposals/fix.md").as_deref(),
            Some("docs/proposals/fix.md")
        );
        assert_eq!(
            sanitize_draft_pr_target_path("docs/guide.md").as_deref(),
            Some("docs/guide.md")
        );
        assert_eq!(
            sanitize_draft_pr_target_path("docs/notes/readme.mdx").as_deref(),
            Some("docs/notes/readme.mdx")
        );
        assert_eq!(
            sanitize_draft_pr_target_path("docs/notes/plain.txt").as_deref(),
            Some("docs/notes/plain.txt")
        );

        for rejected in [
            ".github/workflows/ci.yml",
            "../docs/a.md",
            "docs/../.github/workflows/x.yml",
            "docs/.hidden.md",
            "apps/tauri/src-tauri/src/lib.rs",
            "docs/a.md?ref=main",
            "docs\\a.md",
            "docs/a.md#section",
            "docs/%2e%2e/secret.md",
            "docs/foo.md/../../../Cargo.toml",
            "/docs/a.md",
            "docs/a.rs",
            "docs",
            "docs/",
            "DOCS/a.md",
            "docs//a.md",
            "docs/.git/config.md",
            "docs/a.md\u{0}",
            "docs/a.md\u{85}",
            "docs/C:/evil.md",
            "C:/docs/a.md",
            "docs/foo:bar.md",
            "docs/dir./a.md",
            "docs/<tag>.md",
            "docs/README.MD",
            " docs/a.md",
            "docs/a.md ",
            "Cargo.toml",
            "scripts/release/ship.sh",
        ] {
            assert!(
                sanitize_draft_pr_target_path(rejected).is_none(),
                "expected reject: {rejected}"
            );
        }
    }

    #[test]
    fn contents_path_encoding_cannot_inject_query() {
        assert_eq!(
            encode_github_contents_path("docs/proposals/fix.md"),
            "docs/proposals/fix.md"
        );
        assert_eq!(
            encode_github_contents_path("docs/my notes.md"),
            "docs/my%20notes.md"
        );
        let encoded = encode_github_contents_path("docs/a.md?ref=main#frag");
        assert!(!encoded.contains('?'));
        assert!(!encoded.contains('#'));
        assert!(encoded.contains("%3F"));
    }

    #[test]
    fn draft_commit_uses_docs_default_and_rejects_other_trees() {
        let (path, content) = resolve_draft_pr_commit(
            None,
            None,
            "Fix docs",
            "Body",
            "fix-docs",
            "abcd1234",
        )
        .unwrap();
        assert_eq!(path, "docs/proposals/fix-docs-abcd1234.md");
        assert!(content.contains("# Fix docs"));

        let (path, content) = resolve_draft_pr_commit(
            Some("docs/guide.md"),
            Some("# Guide\n"),
            "T",
            "B",
            "t",
            "abcd1234",
        )
        .unwrap();
        assert_eq!(path, "docs/guide.md");
        assert_eq!(content, "# Guide\n");

        let (path, _) = resolve_draft_pr_commit(
            Some("docs/guide.md"),
            Some("   "),
            "T",
            "B",
            "t",
            "abcd1234",
        )
        .unwrap();
        assert_eq!(path, "docs/proposals/t-abcd1234.md");

        let err = resolve_draft_pr_commit(
            Some(".github/workflows/ci.yml"),
            Some("name: evil\n"),
            "title",
            "body",
            "title",
            "abcd1234",
        )
        .unwrap_err();
        assert!(err.to_string().contains(".github/workflows/ci.yml"));

        // Malicious target_file must fail closed even when file_content is absent or empty.
        for empty_patch in [None, Some(""), Some("   ")] {
            let err = resolve_draft_pr_commit(
                Some(".github/workflows/ci.yml"),
                empty_patch,
                "title",
                "body",
                "title",
                "abcd1234",
            )
            .unwrap_err();
            assert!(err.to_string().contains(".github/workflows/ci.yml"));
        }

        // Empty slug (e.g. non-ASCII or punctuation-only title) falls back cleanly.
        let fallback_slug = normalized_draft_pr_slug(&slugify("!!!"));
        assert_eq!(fallback_slug, "proposal");
        let (path, _) = resolve_draft_pr_commit(None, None, "!!!", "B", "", "abcd1234").unwrap();
        assert_eq!(path, "docs/proposals/proposal-abcd1234.md");

        let short_id = proposal_short_id("../../.github/workflows");
        assert_eq!(short_id, "githubwo");
        let (path, _) =
            resolve_draft_pr_commit(None, None, "T", "B", "slug", &short_id).unwrap();
        assert_eq!(path, "docs/proposals/slug-githubwo.md");
        assert!(!path.contains(".."));
        assert!(is_safe_branch_name(&format!("bot/slug-{short_id}")));
    }
}
