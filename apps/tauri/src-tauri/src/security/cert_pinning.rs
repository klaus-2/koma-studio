use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use rustls::{
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    pki_types::{CertificateDer, ServerName, UnixTime},
    CertificateError, DigitallySignedStruct, Error as TlsError, SignatureScheme,
};
use rustls_platform_verifier::Verifier as PlatformVerifier;
use serde::Serialize;
use sha2::{Digest, Sha256};
use reqwest::redirect::Policy;
use tauri::{AppHandle, Runtime};
use tracing::{error, warn};
use url::Url;

use crate::{
    commands::desktop::build_runtime_config,
    error::{AppError, AppResult},
};

const BUILD_AUTH_API_CERT_PINS: Option<&str> = option_env!("AUTH_API_CERT_PINS_SHA256");
const BUILD_UPDATE_SERVER_CERT_PINS: Option<&str> = option_env!("UPDATE_SERVER_CERT_PINS_SHA256");
static WARNED_UNPINNED_HOSTS: OnceLock<Mutex<BTreeSet<String>>> = OnceLock::new();

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CertificatePinningSnapshot {
    pub configured: bool,
    pub hosts: BTreeMap<String, Vec<String>>,
}

#[derive(Debug, Clone)]
pub(crate) struct PinRuleInput {
    pub url: String,
    pub host: String,
    pub runtime_env: Option<String>,
    pub build_env: Option<&'static str>,
}

pub(crate) fn resolve_pins_from_sources(
    rules: &[PinRuleInput],
) -> AppResult<BTreeMap<String, BTreeSet<String>>> {
    resolve_pins_from_sources_inner(rules, true)
}

fn resolve_pins_from_sources_inner(
    rules: &[PinRuleInput],
    fail_closed: bool,
) -> AppResult<BTreeMap<String, BTreeSet<String>>> {
    let mut resolved = BTreeMap::<String, BTreeSet<String>>::new();
    let mut unpinned_candidates = Vec::<(&str, String)>::new();
    for rule in rules {
        let host = rule.host.trim().to_ascii_lowercase();
        if host.is_empty() {
            continue;
        }
        let source = match (&rule.runtime_env, rule.build_env) {
            (Some(value), _) if !value.trim().is_empty() => ("runtime", value.as_str()),
            (_, Some(value)) if !value.trim().is_empty() => ("build", value),
            _ => {
                unpinned_candidates.push((rule.url.as_str(), host));
                continue;
            }
        };
        let pins = parse_sha256_pins(source.1);
        let invalid_tokens = count_invalid_pin_tokens(source.1);
        if pins.is_empty() {
            error!(host = %host, source = source.0, "malformed certificate pin source");
            if fail_closed {
                return Err(AppError::Security(format!(
                    "Malformed certificate pin source for {host}"
                )));
            }
            continue;
        }
        if invalid_tokens > 0 {
            warn!(
                host = %host,
                source = source.0,
                invalid_tokens,
                "ignoring invalid certificate pin tokens"
            );
        }
        resolved.entry(host).or_default().extend(pins);
    }
    for (url, host) in unpinned_candidates {
        if !resolved.contains_key(&host) {
            warn_unpinned_host(url, &host);
        }
    }
    Ok(resolved)
}

fn warn_unpinned_host(url: &str, host: &str) {
    let Ok(parsed) = Url::parse(url) else {
        return;
    };
    if parsed.scheme() != "https" || is_loopback_host(host) || is_github_host(host) {
        return;
    }
    if cfg!(debug_assertions) {
        return;
    }
    let warned = WARNED_UNPINNED_HOSTS.get_or_init(|| Mutex::new(BTreeSet::new()));
    let mut warned = warned.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if warned.insert(host.to_ascii_lowercase()) {
        warn!(host = %host, "HTTPS endpoint has no certificate pins configured");
    }
}

fn is_loopback_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    matches!(lower.as_str(), "localhost" | "127.0.0.1" | "::1" | "[::1]")
        || lower.ends_with(".localhost")
}

fn is_github_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    lower == "github.com"
        || lower.ends_with(".github.com")
        || lower == "githubusercontent.com"
        || lower.ends_with(".githubusercontent.com")
}

fn pin_rules<R: Runtime>(app: &AppHandle<R>) -> Vec<PinRuleInput> {
    let config = build_runtime_config(app);
    [
        PinRuleInput {
            url: config.auth_api_url.clone(),
            host: parse_host(&config.auth_api_url).unwrap_or_default(),
            runtime_env: std::env::var("AUTH_API_CERT_PINS_SHA256").ok(),
            build_env: BUILD_AUTH_API_CERT_PINS,
        },
        PinRuleInput {
            url: config.runtime_artifacts_url.clone(),
            host: parse_host(&config.runtime_artifacts_url).unwrap_or_default(),
            runtime_env: std::env::var("UPDATE_SERVER_CERT_PINS_SHA256").ok(),
            build_env: BUILD_UPDATE_SERVER_CERT_PINS,
        },
    ]
    .into_iter()
    .filter(|rule| !rule.host.is_empty())
    .collect()
}

#[tauri::command(rename = "desktop-api:security:cert-pinning:snapshot")]
pub fn snapshot<R: Runtime>(app: AppHandle<R>) -> CertificatePinningSnapshot {
    snapshot_from_pins(resolve_certificate_pins(&app))
}

pub fn resolve_certificate_pins<R: Runtime>(app: &AppHandle<R>) -> BTreeMap<String, BTreeSet<String>> {
    let rules = pin_rules(app);
    resolve_pins_from_sources_inner(&rules, false).unwrap_or_default()
}

fn resolve_certificate_pins_checked<R: Runtime>(
    app: &AppHandle<R>,
) -> AppResult<BTreeMap<String, BTreeSet<String>>> {
    let rules = pin_rules(app);
    resolve_pins_from_sources(&rules)
}

fn snapshot_from_pins(
    pins: BTreeMap<String, BTreeSet<String>>,
) -> CertificatePinningSnapshot {
    CertificatePinningSnapshot {
        configured: !pins.is_empty(),
        hosts: pins
            .into_iter()
            .map(|(host, values)| (host, values.into_iter().collect()))
            .collect(),
    }
}

pub fn pinned_http_client<R: Runtime>(
    app: &AppHandle<R>,
    timeout: Duration,
) -> AppResult<reqwest::Client> {
    build_http_client(resolve_certificate_pins_checked(app)?, timeout)
}

pub fn build_http_client(
    pins_by_host: BTreeMap<String, BTreeSet<String>>,
    timeout: Duration,
) -> AppResult<reqwest::Client> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(timeout)
        .redirect(Policy::limited(5))
        .user_agent(concat!("KOMA-Studio/", env!("CARGO_PKG_VERSION")));
    if pins_by_host.is_empty() {
        return builder
            .build()
            .map_err(|error| AppError::network("HTTP client initialization failed.", &error));
    }

    let config_builder = rustls::ClientConfig::builder();
    let crypto_provider = config_builder.crypto_provider().clone();
    let platform_verifier = PlatformVerifier::new(crypto_provider).map_err(|error| {
        error!(error = %error, "platform TLS verifier initialization failed");
        AppError::Security("Platform TLS verifier initialization failed.".to_string())
    })?;
    let mut tls_config = config_builder
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(PinnedServerCertVerifier {
            inner: Arc::new(platform_verifier) as Arc<dyn ServerCertVerifier>,
            pins_by_host,
        }))
        .with_no_client_auth();
    tls_config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    builder = builder.use_preconfigured_tls(tls_config);
    builder
        .build()
        .map_err(|error| AppError::network("HTTP client initialization failed.", &error))
}

pub fn parse_sha256_pins(value: &str) -> BTreeSet<String> {
    value
        .split([',', ';', ' ', '\n', '\r', '\t'])
        .filter_map(normalize_sha256_pin)
        .collect()
}

fn count_invalid_pin_tokens(value: &str) -> usize {
    value
        .split([',', ';', ' ', '\n', '\r', '\t'])
        .map(str::trim)
        .filter(|token| !token.is_empty() && normalize_sha256_pin(token).is_none())
        .count()
}

fn normalize_sha256_pin(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = trimmed
        .trim_start_matches("sha256/")
        .trim_start_matches("sha256-")
        .replace(':', "")
        .to_ascii_uppercase();
    (normalized.len() == 64 && normalized.chars().all(|ch| ch.is_ascii_hexdigit()))
        .then_some(normalized)
}

pub fn parse_host(value: &str) -> Option<String> {
    Url::parse(value)
        .ok()
        .and_then(|url| url.host_str().map(|host| host.trim().to_ascii_lowercase()))
        .filter(|host| !host.is_empty())
}

#[derive(Debug)]
struct PinnedServerCertVerifier {
    inner: Arc<dyn ServerCertVerifier>,
    pins_by_host: BTreeMap<String, BTreeSet<String>>,
}

impl ServerCertVerifier for PinnedServerCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        let verified = self.inner.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        )?;
        let host = server_name.to_str().to_ascii_lowercase();
        let Some(allowed_pins) = self.pins_by_host.get(host.as_str()) else {
            return Ok(verified);
        };
        // HPKP semantics: the pin may anchor on any certificate in the
        // presented chain (leaf, intermediate or root), so leaf rotation
        // does not break deployed clients.
        let chain = std::iter::once(end_entity).chain(intermediates.iter());
        for certificate in chain {
            let presented_pins = certificate_pins(certificate.as_ref());
            if presented_pins.iter().any(|pin| allowed_pins.contains(pin)) {
                return Ok(verified);
            }
        }

        error!(host = %host, "TLS certificate pin validation failed");
        Err(TlsError::InvalidCertificate(
            CertificateError::ApplicationVerificationFailure,
        ))
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

fn certificate_pins(certificate_der: &[u8]) -> BTreeSet<String> {
    let mut pins = BTreeSet::from([sha256_hex(certificate_der)]);
    if let Some(spki_der) = extract_subject_public_key_info_der(certificate_der) {
        pins.insert(sha256_hex(spki_der));
    }
    pins
}

fn sha256_hex(value: &[u8]) -> String {
    let digest = Sha256::digest(value);
    hex::encode(digest).to_ascii_uppercase()
}

fn extract_subject_public_key_info_der(certificate_der: &[u8]) -> Option<&[u8]> {
    let (_, cert_value_start, _, cert_value_end) = read_der_tlv(certificate_der, 0, 0x30)?;
    let (tbs_start, tbs_value_start, _, tbs_value_end) =
        read_der_tlv(certificate_der, cert_value_start, 0x30)?;
    if tbs_value_end > cert_value_end {
        return None;
    }

    let mut cursor = tbs_value_start;
    if certificate_der.get(cursor) == Some(&0xA0) {
        cursor = read_der_tlv_any(certificate_der, cursor)?.3;
    }
    for expected in [0x02, 0x30, 0x30, 0x30, 0x30] {
        cursor = read_der_tlv(certificate_der, cursor, expected)?.3;
    }
    let (spki_start, _, spki_end, _) = read_der_tlv(certificate_der, cursor, 0x30)?;
    if spki_start < tbs_start || spki_end > tbs_value_end {
        return None;
    }
    Some(&certificate_der[spki_start..spki_end])
}

fn read_der_tlv(
    input: &[u8],
    offset: usize,
    expected_tag: u8,
) -> Option<(usize, usize, usize, usize)> {
    let (tag, value_start, value_end, full_end) = read_der_tlv_any(input, offset)?;
    if tag == expected_tag {
        Some((offset, value_start, value_end, full_end))
    } else {
        None
    }
}

fn read_der_tlv_any(input: &[u8], offset: usize) -> Option<(u8, usize, usize, usize)> {
    let tag = *input.get(offset)?;
    let first_len = *input.get(offset + 1)?;
    if first_len & 0x80 == 0 {
        let value_start = offset + 2;
        let value_end = value_start.checked_add(first_len as usize)?;
        return (value_end <= input.len()).then_some((tag, value_start, value_end, value_end));
    }

    let len_bytes = (first_len & 0x7F) as usize;
    if len_bytes == 0 || len_bytes > 4 {
        return None;
    }
    let mut len = 0usize;
    for byte in input.get(offset + 2..offset + 2 + len_bytes)? {
        len = len.checked_mul(256)?.checked_add(*byte as usize)?;
    }
    let value_start = offset + 2 + len_bytes;
    let value_end = value_start.checked_add(len)?;
    (value_end <= input.len()).then_some((tag, value_start, value_end, value_end))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PIN_A: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const PIN_B: &str = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

    fn rule(host: &str, runtime_env: Option<&str>, build_env: Option<&'static str>) -> PinRuleInput {
        PinRuleInput {
            url: format!("https://{host}/api"),
            host: host.to_string(),
            runtime_env: runtime_env.map(str::to_string),
            build_env,
        }
    }

    #[test]
    fn resolves_build_time_embedded_pins_when_runtime_env_unset() {
        let pins = resolve_pins_from_sources(&[rule("auth.example.com", None, Some(PIN_A))]).unwrap();
        assert_eq!(pins["auth.example.com"], BTreeSet::from([PIN_A.to_string()]));
    }

    #[test]
    fn runtime_env_overrides_build_time_embedded_pins() {
        let pins = resolve_pins_from_sources(&[rule(
            "auth.example.com",
            Some(PIN_B),
            Some(PIN_A),
        )])
        .unwrap();
        assert_eq!(pins["auth.example.com"], BTreeSet::from([PIN_B.to_string()]));
    }

    #[test]
    fn empty_sources_leave_pinning_disabled() {
        let pins = resolve_pins_from_sources(&[rule("auth.example.com", Some("   "), Some(""))]).unwrap();
        assert!(pins.is_empty());
    }

    #[test]
    fn malformed_non_empty_pin_fails_closed() {
        let runtime_err =
            resolve_pins_from_sources(&[rule("auth.example.com", Some("not-a-pin"), None)]);
        assert!(matches!(runtime_err, Err(AppError::Security(_))));

        let build_err =
            resolve_pins_from_sources(&[rule("auth.example.com", None, Some("sha256/short"))]);
        assert!(matches!(build_err, Err(AppError::Security(_))));
    }

    #[test]
    fn same_host_rules_merge_pins_and_never_drop_previous_rule() {
        let merged = resolve_pins_from_sources(&[
            rule("api.example.com", Some(PIN_A), None),
            rule("api.example.com", Some(""), None),
            rule("API.EXAMPLE.COM", None, Some(PIN_B)),
        ])
        .unwrap();
        assert_eq!(
            merged["api.example.com"],
            BTreeSet::from([PIN_A.to_string(), PIN_B.to_string()])
        );
    }

    #[test]
    fn duplicate_valid_pins_report_zero_invalid_tokens() {
        let dup_raw = format!("{PIN_A}, {PIN_A}");
        assert_eq!(parse_sha256_pins(&dup_raw), BTreeSet::from([PIN_A.to_string()]));
        assert_eq!(count_invalid_pin_tokens(&dup_raw), 0);

        let mixed_raw = format!("{PIN_A}, not-a-pin");
        assert_eq!(
            parse_sha256_pins(&mixed_raw),
            BTreeSet::from([PIN_A.to_string()])
        );
        assert_eq!(count_invalid_pin_tokens(&mixed_raw), 1);
    }

    #[test]
    fn host_classifiers_handle_loopback_and_github_domains() {
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("[::1]"));
        assert!(is_loopback_host("sub.localhost"));
        assert!(!is_loopback_host("api.koma-studio.site"));

        assert!(is_github_host("github.com"));
        assert!(is_github_host("objects.githubusercontent.com"));
        assert!(!is_github_host("koma-studio.site"));
    }

    #[test]
    fn snapshot_from_pins_reports_configured_and_hosts() {
        let pins = BTreeMap::from([(
            "auth.example.com".to_string(),
            BTreeSet::from([PIN_A.to_string()]),
        )]);
        let snapshot = snapshot_from_pins(pins);
        assert!(snapshot.configured);
        assert_eq!(snapshot.hosts["auth.example.com"], vec![PIN_A.to_string()]);
        assert!(!snapshot_from_pins(BTreeMap::new()).configured);
    }

    fn synthetic_certificate(spki: &[u8]) -> Vec<u8> {
        let mut tbs = vec![0xA0, 0x00, 0x02, 0x01, 0x01, 0x30, 0x00, 0x30, 0x00, 0x30, 0x00, 0x30, 0x00];
        tbs.extend_from_slice(spki);
        let mut certificate = vec![0x30, (tbs.len() + 2) as u8, 0x30, tbs.len() as u8];
        certificate.extend_from_slice(&tbs);
        certificate
    }

    #[derive(Debug)]
    struct StubAcceptVerifier;

    impl ServerCertVerifier for StubAcceptVerifier {
        fn verify_server_cert(
            &self,
            _end_entity: &CertificateDer<'_>,
            _intermediates: &[CertificateDer<'_>],
            _server_name: &ServerName<'_>,
            _ocsp_response: &[u8],
            _now: UnixTime,
        ) -> Result<ServerCertVerified, TlsError> {
            Ok(ServerCertVerified::assertion())
        }

        fn verify_tls12_signature(
            &self,
            _message: &[u8],
            _cert: &CertificateDer<'_>,
            _dss: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, TlsError> {
            Ok(HandshakeSignatureValid::assertion())
        }

        fn verify_tls13_signature(
            &self,
            _message: &[u8],
            _cert: &CertificateDer<'_>,
            _dss: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, TlsError> {
            Ok(HandshakeSignatureValid::assertion())
        }

        fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
            vec![SignatureScheme::RSA_PSS_SHA256]
        }
    }

    #[derive(Debug)]
    struct StubRejectVerifier;

    impl ServerCertVerifier for StubRejectVerifier {
        fn verify_server_cert(
            &self,
            _end_entity: &CertificateDer<'_>,
            _intermediates: &[CertificateDer<'_>],
            _server_name: &ServerName<'_>,
            _ocsp_response: &[u8],
            _now: UnixTime,
        ) -> Result<ServerCertVerified, TlsError> {
            Err(TlsError::InvalidCertificate(CertificateError::UnknownIssuer))
        }

        fn verify_tls12_signature(
            &self,
            _message: &[u8],
            _cert: &CertificateDer<'_>,
            _dss: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, TlsError> {
            Ok(HandshakeSignatureValid::assertion())
        }

        fn verify_tls13_signature(
            &self,
            _message: &[u8],
            _cert: &CertificateDer<'_>,
            _dss: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, TlsError> {
            Ok(HandshakeSignatureValid::assertion())
        }

        fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
            vec![SignatureScheme::RSA_PSS_SHA256]
        }
    }

    #[test]
    fn pinned_verifier_accepts_leaf_spki_and_intermediate_and_rejects_unpinned_chain() {
        let host = "api.example.com";
        let server_name = ServerName::try_from(host).unwrap();
        let spki = [0x30, 0x03, 0x03, 0x01, 0x00];
        let leaf = synthetic_certificate(&spki);
        let leaf_spki = extract_subject_public_key_info_der(&leaf).unwrap();
        let leaf_spki_pin = sha256_hex(leaf_spki);
        let leaf_der_pin = sha256_hex(&leaf);
        let intermediate = synthetic_certificate(&[0x30, 0x03, 0x03, 0x01, 0x01]);
        let intermediate_pin = sha256_hex(&intermediate);

        for pin in [leaf_spki_pin, leaf_der_pin] {
            let leaf_verifier = PinnedServerCertVerifier {
                inner: Arc::new(StubAcceptVerifier),
                pins_by_host: BTreeMap::from([(host.to_string(), BTreeSet::from([pin]))]),
            };
            assert!(leaf_verifier
                .verify_server_cert(
                    &CertificateDer::from(leaf.clone()),
                    &[],
                    &server_name,
                    &[],
                    UnixTime::now(),
                )
                .is_ok());
        }

        let intermediate_verifier = PinnedServerCertVerifier {
            inner: Arc::new(StubAcceptVerifier),
            pins_by_host: BTreeMap::from([(
                host.to_string(),
                BTreeSet::from([intermediate_pin]),
            )]),
        };
        assert!(intermediate_verifier
            .verify_server_cert(
                &CertificateDer::from(leaf.clone()),
                &[CertificateDer::from(intermediate)],
                &server_name,
                &[],
                UnixTime::now(),
            )
            .is_ok());

        let unpinned_verifier = PinnedServerCertVerifier {
            inner: Arc::new(StubAcceptVerifier),
            pins_by_host: BTreeMap::from([(host.to_string(), BTreeSet::from([PIN_A.to_string()]))]),
        };
        assert!(matches!(
            unpinned_verifier.verify_server_cert(
                &CertificateDer::from(leaf.clone()),
                &[],
                &server_name,
                &[],
                UnixTime::now(),
            ),
            Err(TlsError::InvalidCertificate(
                CertificateError::ApplicationVerificationFailure
            ))
        ));

        let other_host_verifier = PinnedServerCertVerifier {
            inner: Arc::new(StubAcceptVerifier),
            pins_by_host: BTreeMap::from([(
                "other.example.com".to_string(),
                BTreeSet::from([PIN_B.to_string()]),
            )]),
        };
        assert!(other_host_verifier
            .verify_server_cert(
                &CertificateDer::from(leaf),
                &[],
                &server_name,
                &[],
                UnixTime::now(),
            )
            .is_ok());
    }

    #[test]
    fn pinned_verifier_still_fails_when_platform_verifier_rejects() {
        let host = "api.example.com";
        let server_name = ServerName::try_from(host).unwrap();
        let certificate = synthetic_certificate(&[0x30, 0x03, 0x03, 0x01, 0x00]);
        let pin = sha256_hex(&certificate);
        let verifier = PinnedServerCertVerifier {
            inner: Arc::new(StubRejectVerifier),
            pins_by_host: BTreeMap::from([(host.to_string(), BTreeSet::from([pin]))]),
        };
        assert!(matches!(
            verifier.verify_server_cert(
                &CertificateDer::from(certificate),
                &[],
                &server_name,
                &[],
                UnixTime::now(),
            ),
            Err(TlsError::InvalidCertificate(CertificateError::UnknownIssuer))
        ));
    }

    #[test]
    fn build_http_client_succeeds_with_and_without_pins() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        assert!(build_http_client(BTreeMap::new(), Duration::from_secs(1)).is_ok());
        let pins = BTreeMap::from([(
            "api.example.com".to_string(),
            BTreeSet::from([PIN_A.to_string()]),
        )]);
        assert!(build_http_client(pins, Duration::from_secs(1)).is_ok());
    }

    #[test]
    fn parses_hex_and_colon_pins() {
        let pins = parse_sha256_pins(
            "sha256/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa, BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB:BB",
        );
        assert!(pins.contains(PIN_A));
        assert!(pins.contains(PIN_B));
    }

    #[test]
    fn rejects_non_sha256_length() {
        assert!(parse_sha256_pins("abc").is_empty());
    }

    #[test]
    fn extracts_spki_der_from_certificate_structure() {
        let spki = [0x30, 0x03, 0x03, 0x01, 0x00];
        let mut tbs = vec![
            0xA0, 0x00, 0x02, 0x01, 0x01, 0x30, 0x00, 0x30, 0x00, 0x30, 0x00, 0x30, 0x00,
        ];
        tbs.extend_from_slice(&spki);
        let mut cert = vec![0x30, (tbs.len() + 2) as u8, 0x30, tbs.len() as u8];
        cert.extend_from_slice(&tbs);

        assert_eq!(
            extract_subject_public_key_info_der(&cert),
            Some(spki.as_slice())
        );
    }
}
