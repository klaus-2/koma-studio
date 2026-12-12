use std::{env, sync::OnceLock};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GpuAdapter {
    /// Original enumeration index. On Windows this is the DXGI ordinal and is
    /// never reused as a CUDA/HIP device index.
    pub enumeration_index: u32,
    pub vendor_id: Option<u32>,
    pub name: String,
    pub dedicated_memory_bytes: Option<u64>,
    /// Physical device identity from DRM when the kernel exposes it.
    pub device_identity: Option<String>,
}

static GPU_ADAPTERS: OnceLock<Vec<GpuAdapter>> = OnceLock::new();

#[cfg(windows)]
fn probe_platform_adapters() -> Vec<GpuAdapter> {
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_ERROR_NOT_FOUND, IDXGIFactory1,
    };

    let Ok(factory) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else {
        return Vec::new();
    };

    let mut adapters = Vec::new();
    let software_flag = DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32;
    for index in 0..64 {
        let adapter = match unsafe { factory.EnumAdapters1(index) } {
            Ok(adapter) => adapter,
            Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
            Err(_) => break,
        };
        let Ok(desc) = (unsafe { adapter.GetDesc1() }) else {
            continue;
        };
        if (desc.Flags & software_flag) != 0 || desc.VendorId == 0x1414 {
            continue;
        }
        let end = desc
            .Description
            .iter()
            .position(|&ch| ch == 0)
            .unwrap_or(desc.Description.len());
        let name = String::from_utf16_lossy(&desc.Description[..end])
            .trim()
            .to_string();
        if !name.is_empty() || desc.VendorId != 0 {
            adapters.push(GpuAdapter {
                enumeration_index: index,
                vendor_id: Some(desc.VendorId),
                name,
                dedicated_memory_bytes: u64::try_from(desc.DedicatedVideoMemory)
                    .ok()
                    .filter(|bytes| *bytes > 0),
                device_identity: Some(format!("dxgi-{index}")),
            });
        }
    }
    adapters
}

#[cfg(target_os = "linux")]
fn probe_platform_adapters() -> Vec<GpuAdapter> {
    use std::{collections::HashSet, fs, path::Path};

    let drm_root = Path::new("/sys/class/drm");
    let Ok(entries) = fs::read_dir(drm_root) else {
        return Vec::new();
    };
    let mut adapters = Vec::new();
    let mut cards = Vec::new();
    for entry in entries.flatten() {
        let card_name = entry.file_name();
        let card_str = card_name.to_string_lossy();
        if !card_str.starts_with("card") || card_str.contains('-') {
            continue;
        }
        cards.push((card_str.into_owned(), entry.path()));
    }
    cards.sort_by(|left, right| {
        let left_index = left.0.trim_start_matches("card").parse::<u32>().ok();
        let right_index = right.0.trim_start_matches("card").parse::<u32>().ok();
        left_index
            .cmp(&right_index)
            .then_with(|| left.0.cmp(&right.0))
    });

    let mut seen_devices = HashSet::new();
    for (card_str, card_path) in cards {
        let device_dir = card_path.join("device");
        let Some(device_id) = fs::canonicalize(&device_dir).ok() else {
            continue;
        };
        if !seen_devices.insert(device_id.clone()) {
            continue;
        }
        let Ok(raw_vendor) = fs::read_to_string(device_dir.join("vendor")) else {
            continue;
        };
        let parsed_vendor = u32::from_str_radix(raw_vendor.trim().trim_start_matches("0x"), 16).ok();
        let product_name = fs::read_to_string(device_dir.join("product_name"))
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let name = product_name.unwrap_or_else(|| {
            canonical_vendor_token(parsed_vendor)
                .unwrap_or_default()
                .to_string()
        });
        if parsed_vendor.is_some() || !name.is_empty() {
            let enumeration_index = card_str
                .trim_start_matches("card")
                .parse::<u32>()
                .unwrap_or(u32::MAX);
            adapters.push(GpuAdapter {
                enumeration_index,
                vendor_id: parsed_vendor,
                name,
                dedicated_memory_bytes: None,
                device_identity: Some(format!("drm-{}", device_id.to_string_lossy())),
            });
        }
    }
    adapters
}

#[cfg(not(any(windows, target_os = "linux")))]
fn probe_platform_adapters() -> Vec<GpuAdapter> {
    Vec::new()
}

const fn canonical_vendor_token(vendor_id: Option<u32>) -> Option<&'static str> {
    match vendor_id {
        Some(0x10de) => Some("nvidia"),
        Some(0x1002) => Some("amd"),
        Some(0x8086) => Some("intel"),
        _ => None,
    }
}

pub fn detect_gpu_adapters() -> &'static [GpuAdapter] {
    GPU_ADAPTERS.get_or_init(probe_platform_adapters).as_slice()
}

pub(crate) fn descriptor_for_adapter(adapter: &GpuAdapter) -> String {
    let trimmed = adapter.name.trim().to_ascii_lowercase();
    match canonical_vendor_token(adapter.vendor_id) {
        Some(vendor) if !trimmed.contains(vendor) => {
            if trimmed.is_empty() {
                vendor.to_string()
            } else {
                format!("{vendor} {trimmed}")
            }
        }
        _ => trimmed,
    }
}

pub(super) fn collect_gpu_adapters() -> Vec<GpuAdapter> {
    detect_gpu_adapters().to_vec()
}

pub(super) fn platform_key() -> &'static str {
    match env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        "linux" => "linux",
        other => other,
    }
}

pub(super) fn is_nvidia_vendor(vendor: &str) -> bool {
    vendor.contains("nvidia")
}

pub(super) fn is_legacy_nvidia_descriptor(vendor: &str) -> bool {
    if !is_nvidia_vendor(vendor) {
        return false;
    }
    if vendor.contains("ven_") || vendor.contains("dev_") || vendor.contains("subsys_") {
        return false;
    }
    [
        "gtx 750", "gtx 950", "gtx 960", "gtx 970", "gtx 980",
        "gtx 10", "1050", "1060", "1070", "1080",
        "titan x", "titan v", "v100",
        "mx110", "mx130", "mx150", "mx230", "mx250", "mx330",
        "p1000", "p2000", "p4000", "p5000", "p6000", "m1000", "m2000", "m4000", "m5000", "m6000",
    ]
    .iter()
    .any(|needle| vendor.contains(needle))
}

pub(super) fn is_amd_vendor(vendor: &str) -> bool {
    vendor.contains("advanced micro devices") || vendor.contains("amd") || vendor.contains("radeon")
}

pub(super) fn is_intel_vendor(vendor: &str) -> bool {
    vendor.contains("intel")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adapter_descriptors_are_stable_lowercase_and_keep_vendor_identity() {
        let adapter = |name: &str, vendor_id: Option<u32>| GpuAdapter {
            enumeration_index: 0,
            vendor_id,
            name: name.to_string(),
            dedicated_memory_bytes: None,
            device_identity: Some("test:adapter".to_string()),
        };
        assert_eq!(
            descriptor_for_adapter(&adapter("GeForce RTX 5060", Some(0x10de))),
            "nvidia geforce rtx 5060"
        );
        assert_eq!(
            descriptor_for_adapter(&adapter("", Some(0x8086))),
            "intel"
        );
        assert_eq!(
            descriptor_for_adapter(&adapter("Radeon RX 7800 XT", None)),
            "radeon rx 7800 xt"
        );
    }

    #[test]
    fn legacy_pascal_matches_adapter_description_only() {
        assert!(is_legacy_nvidia_descriptor("nvidia geforce gtx 1080 ti"));
        assert!(is_legacy_nvidia_descriptor("nvidia geforce gtx 1060 6gb"));
        assert!(!is_legacy_nvidia_descriptor("nvidia geforce rtx 4070"));
        assert!(!is_legacy_nvidia_descriptor(
            "pci\\ven_10de&dev_2684&subsys_106010de"
        ));
        assert!(!is_legacy_nvidia_descriptor("radeon rx 1060m mock"));
        assert!(is_amd_vendor("amd radeon rx 7800 xt"));
    }

    #[test]
    fn legacy_matcher_covers_maxwell_and_volta_without_touching_modern_cuda() {
        for descriptor in [
            "nvidia geforce gtx 750 ti",
            "nvidia geforce gtx 980 ti",
            "nvidia geforce mx150",
            "nvidia tesla v100-sxm2",
            "nvidia titan v",
        ] {
            assert!(
                is_legacy_nvidia_descriptor(descriptor),
                "{descriptor} must use nvidia-cuda-legacy"
            );
        }
        for descriptor in [
            "nvidia geforce gtx 1650",
            "nvidia geforce rtx 2060",
            "nvidia geforce rtx 3060",
            "nvidia geforce rtx 4090",
            "nvidia geforce rtx 5060 laptop",
        ] {
            assert!(
                !is_legacy_nvidia_descriptor(descriptor),
                "{descriptor} must stay on nvidia-cuda"
            );
        }
    }
}
