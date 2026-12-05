use serde_json::json;

use super::*;

#[test]
fn merged_with_secrets_inserts_credentials_into_object_only() {
    let secrets = BloggerSecrets {
        client_secret: "sec-123".to_string(),
        refresh_token: "ref-456".to_string(),
    };

    let merged = merged_with_secrets(json!({ "blogId": "blog-1" }), &secrets);
    assert_eq!(merged["blogId"], json!("blog-1"));
    assert_eq!(merged["clientSecret"], json!("sec-123"));
    assert_eq!(merged["refreshToken"], json!("ref-456"));

    let non_object = merged_with_secrets(json!("plain"), &secrets);
    assert_eq!(non_object, json!("plain"));
}

#[test]
fn string_or_empty_returns_trimmed_non_empty_string_only() {
    let payload = json!({
        "present": "  hello  ",
        "blank": "   ",
        "number": 42,
    });

    assert_eq!(string_or_empty(&payload, "present"), Some("hello".to_string()));
    assert_eq!(string_or_empty(&payload, "blank"), None);
    assert_eq!(string_or_empty(&payload, "number"), None);
    assert_eq!(string_or_empty(&payload, "missing"), None);
}

#[test]
fn default_config_contains_expected_structure() {
    let cfg = default_config();
    assert_eq!(cfg["label"], json!("Blogger"));
    assert_eq!(cfg["clientId"], json!(""));
    assert_eq!(cfg["blogId"], json!(""));
    assert_eq!(cfg["defaultLabels"], json!([]));
    assert_eq!(cfg["hasClientSecret"], json!(false));
    assert_eq!(cfg["hasRefreshToken"], json!(false));
    assert_eq!(cfg["optimizer"]["enabled"], json!(false));
    assert_eq!(cfg["preprocess"]["maxWidth"], json!(1600));
    assert_eq!(cfg["preprocess"]["quality"], json!(92));
}

#[test]
fn normalize_config_trims_strings_filters_labels_and_preserves_nested_objects() {
    let normalized = normalize_config(&json!({
        "label": "  My Blog  ",
        "clientId": "  cid-1  ",
        "blogId": "  bid-9  ",
        "defaultLabels": ["  manga ", "", "   ", 123, "chapter"],
        "optimizer": { "enabled": true, "provider": "cloudinary" },
        "preprocess": "not-an-object",
    }));

    assert_eq!(normalized["label"], json!("My Blog"));
    assert_eq!(normalized["clientId"], json!("cid-1"));
    assert_eq!(normalized["blogId"], json!("bid-9"));
    assert_eq!(normalized["defaultLabels"], json!(["manga", "chapter"]));
    assert_eq!(normalized["optimizer"]["enabled"], json!(true));
    assert_eq!(normalized["preprocess"]["enabled"], json!(false));
}

#[test]
fn validate_runtime_config_checks_required_fields_and_secrets() {
    let valid_config = json!({ "clientId": "cid", "blogId": "bid" });
    let valid_secrets = BloggerSecrets {
        client_secret: "sec".to_string(),
        refresh_token: "ref".to_string(),
    };
    assert!(validate_runtime_config(&valid_config, &valid_secrets).is_ok());

    let missing_client = json!({ "clientId": "", "blogId": "bid" });
    assert!(validate_runtime_config(&missing_client, &valid_secrets).is_err());

    let missing_blog = json!({ "clientId": "cid", "blogId": "" });
    assert!(validate_runtime_config(&missing_blog, &valid_secrets).is_err());

    let missing_secret = BloggerSecrets {
        client_secret: String::new(),
        refresh_token: "ref".to_string(),
    };
    assert!(validate_runtime_config(&valid_config, &missing_secret).is_err());

    let missing_refresh = BloggerSecrets {
        client_secret: "sec".to_string(),
        refresh_token: String::new(),
    };
    assert!(validate_runtime_config(&valid_config, &missing_refresh).is_err());
}

#[test]
fn merged_labels_trims_skips_empty_and_deduplicates_in_order() {
    let left = vec![json!("  manga "), json!(""), json!(99), json!("action")];
    let right = vec![json!("action"), json!("  ch01  "), json!("manga")];

    assert_eq!(
        merged_labels(Some(&left), Some(&right)),
        vec!["manga".to_string(), "action".to_string(), "ch01".to_string()]
    );
    assert!(merged_labels(None, None).is_empty());
}

#[test]
fn html_escape_escapes_all_special_characters() {
    assert_eq!(
        html_escape(r#"<img alt="a & 'b'" />"#),
        "&lt;img alt=&quot;a &amp; &#39;b&#39;&quot; /&gt;"
    );
    assert_eq!(html_escape("plain text 123"), "plain text 123");
}

#[test]
fn encode_component_percent_encodes_reserved_bytes() {
    assert_eq!(encode_component("blog-123_ok"), "blog-123_ok");
    assert_eq!(encode_component("a/b c?d=1"), "a%2Fb+c%3Fd%3D1");
}
