use serde_json::json;

use super::*;

#[test]
fn validated_delete_hash_accepts_alphanumeric_and_trims() {
    let data = json!({ "deletehash": "  AbC123xyz  " });
    assert_eq!(validated_delete_hash(&data), Some("AbC123xyz"));
}

#[test]
fn validated_delete_hash_rejects_missing_empty_or_malformed() {
    assert_eq!(validated_delete_hash(&json!({})), None);
    assert_eq!(validated_delete_hash(&json!({ "deletehash": "   " })), None);
    assert_eq!(validated_delete_hash(&json!({ "deletehash": 12345 })), None);
    assert_eq!(
        validated_delete_hash(&json!({ "deletehash": "../etc/passwd" })),
        None
    );
    assert_eq!(
        validated_delete_hash(&json!({ "deletehash": "abc-def_123" })),
        None
    );
    let too_long = "a".repeat(129);
    assert_eq!(
        validated_delete_hash(&json!({ "deletehash": too_long })),
        None
    );
    let exact_max = "b".repeat(128);
    assert_eq!(
        validated_delete_hash(&json!({ "deletehash": exact_max.clone() })),
        Some(exact_max.as_str())
    );
}

#[test]
fn prune_rate_ledger_retains_only_records_within_window() {
    let now = 10_000_000_i64;
    let cutoff = now - RATE_WINDOW_MS;
    let mut ledger = RateLedger {
        version: 1,
        records: vec![
            RateRecord {
                id: "expired".to_string(),
                timestamp_ms: cutoff - 1,
            },
            RateRecord {
                id: "boundary".to_string(),
                timestamp_ms: cutoff,
            },
            RateRecord {
                id: "recent".to_string(),
                timestamp_ms: now - 1_000,
            },
        ],
    };

    prune_rate_ledger(&mut ledger, now);

    let ids: Vec<&str> = ledger.records.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids, vec!["boundary", "recent"]);
}

#[test]
fn default_config_uses_expected_v2_defaults() {
    let config = default_config();
    assert_eq!(config.version, 2);
    assert!(config.keys.is_empty());
    assert_eq!(config.rate_limit_per_hour, DEFAULT_RATE_LIMIT_PER_HOUR);
    assert_eq!(config.batch_delay_ms, DEFAULT_BATCH_DELAY_MS);
}

#[test]
fn normalize_stored_config_truncates_keys_and_clamps_limits() {
    let keys = (0..40)
        .map(|index| StoredImgurKey {
            id: ImgurKeyId(format!("key-{index}")),
            label: format!("Key {index}"),
            enabled: true,
        })
        .collect();

    let low = normalize_stored_config(StoredImgurConfig {
        version: 2,
        keys,
        rate_limit_per_hour: 0,
        batch_delay_ms: 999_999,
    });
    assert_eq!(low.keys.len(), MAX_KEYS);
    assert_eq!(low.rate_limit_per_hour, 1);
    assert_eq!(low.batch_delay_ms, 60_000);

    let high = normalize_stored_config(StoredImgurConfig {
        version: 2,
        keys: Vec::new(),
        rate_limit_per_hour: 99_999,
        batch_delay_ms: 500,
    });
    assert_eq!(high.rate_limit_per_hour, 5000);
    assert_eq!(high.batch_delay_ms, 500);
}

#[test]
fn valid_identifier_and_validate_key_id_enforce_charset_and_length() {
    assert!(valid_identifier("key_01-prod.main"));
    assert!(validate_key_id(&ImgurKeyId("key_01-prod.main".to_string())).is_ok());

    assert!(!valid_identifier(""));
    assert!(!valid_identifier("bad/path"));
    assert!(!valid_identifier("has space"));
    assert!(!valid_identifier("non-ascii-é"));
    assert!(!valid_identifier(&"a".repeat(129)));
    assert!(valid_identifier(&"a".repeat(128)));

    assert!(validate_key_id(&ImgurKeyId("../escape".to_string())).is_err());
}

#[test]
fn validate_client_id_trims_and_rejects_invalid_values() {
    assert_eq!(
        validate_client_id("  abc123XYZ  ").unwrap(),
        "abc123XYZ".to_string()
    );
    assert!(validate_client_id("   ").is_err());
    assert!(validate_client_id(&"x".repeat(257)).is_err());
    assert!(validate_client_id(&"x".repeat(256)).is_ok());
    assert!(validate_client_id("non-ascii-é").is_err());
    assert!(validate_client_id("ctrl\x07char").is_err());
}

#[test]
fn sanitize_label_strips_control_chars_truncates_and_falls_back() {
    assert_eq!(sanitize_label("  Primary\x00 Key  "), "Primary Key");
    assert_eq!(sanitize_label("   \n\t  "), "Imgur");
    assert_eq!(sanitize_label(&"z".repeat(200)).len(), 128);
}

#[test]
fn key_account_is_deterministic_and_distinct_per_id() {
    let first = key_account(&ImgurKeyId("key-a".to_string()));
    let first_repeat = key_account(&ImgurKeyId("key-a".to_string()));
    let second = key_account(&ImgurKeyId("key-b".to_string()));

    assert!(first.starts_with("imgur-client:"));
    assert_eq!(first, first_repeat);
    assert_ne!(first, second);
}

#[test]
fn required_string_extracts_trimmed_value_or_errors() {
    let payload = json!({ "id": "  img42  ", "empty": "   ", "num": 7 });
    assert_eq!(required_string(&payload, "id").unwrap(), "img42");
    assert!(required_string(&payload, "empty").is_err());
    assert!(required_string(&payload, "num").is_err());
    assert!(required_string(&payload, "missing").is_err());
}

#[test]
fn required_https_url_accepts_https_and_rejects_unsafe_urls() {
    let valid = json!({ "link": "https://i.imgur.com/abc123.png" });
    assert_eq!(
        required_https_url(&valid, "link").unwrap(),
        "https://i.imgur.com/abc123.png"
    );

    let http_only = json!({ "link": "http://i.imgur.com/abc123.png" });
    assert!(required_https_url(&http_only, "link").is_err());

    let file_scheme = json!({ "link": "file:///etc/passwd" });
    assert!(required_https_url(&file_scheme, "link").is_err());

    let malformed = json!({ "link": "not a url" });
    assert!(required_https_url(&malformed, "link").is_err());
}
