// FFI wrapper around rtx_vsr_host.dll (NVIDIA RTX VSR / NGX Feature 16).
//
// The DLL exposes exactly three functions and is what does all the GPU work:
//   int  vsr_init(const wchar_t* snippet_dir);
//   int  vsr_upscale(const uint8_t* src, int sw, int sh,
//                    uint8_t* dst, int dw, int dh, int quality);
//   void vsr_shutdown();
//
// `snippet_dir` must be the directory that also holds nvngx_vsr.dll; NGX loads
// the snippet from there. Failures are never silent: vsr_init returns 0 and
// writes a reason to <snippet_dir>\vsr_run.log.

use libloading::Library;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;

type VsInitFn = unsafe extern "C" fn(*const u16) -> i32;
type VsUpscaleFn = unsafe extern "C" fn(*const u8, i32, i32, *mut u8, i32, i32, i32) -> i32;
type VsShutdownFn = unsafe extern "C" fn();

pub struct VsrHost {
    _library: Library,
    upscale: VsUpscaleFn,
    shutdown: VsShutdownFn,
}

impl VsrHost {
    /// Loads the host DLL and creates the NGX session. Returns a human-readable
    /// error (not a raw HRESULT) so the UI can show something actionable.
    pub unsafe fn open(root: &Path) -> Result<Self, String> {
        let library = Library::new(root.join("rtx_vsr_host.dll"))
            .map_err(|e| format!("无法加载 rtx_vsr_host.dll: {e}"))?;
        let init = *library
            .get::<VsInitFn>(b"vsr_init\0")
            .map_err(|e| format!("rtx_vsr_host.dll 缺少 vsr_init: {e}"))?;
        let upscale = *library
            .get::<VsUpscaleFn>(b"vsr_upscale\0")
            .map_err(|e| format!("rtx_vsr_host.dll 缺少 vsr_upscale: {e}"))?;
        let shutdown = *library
            .get::<VsShutdownFn>(b"vsr_shutdown\0")
            .map_err(|e| format!("rtx_vsr_host.dll 缺少 vsr_shutdown: {e}"))?;

        if !root.join("nvngx_vsr.dll").is_file() {
            return Err(format!(
                "缺少 nvngx_vsr.dll（应在 {}）",
                root.display()
            ));
        }

        let dir = wide(root);
        if init(dir.as_ptr()) == 0 {
            return Err(
                "RTX VSR 初始化失败：需要 NVIDIA RTX 20 系以上显卡与 550+ 驱动。\
                 详见 vsr_run.log。"
                    .into(),
            );
        }

        Ok(Self {
            _library: library,
            upscale,
            shutdown,
        })
    }

    /// Runs one upscale. `quality` is clamped to 0..=4 by the DLL, but we clamp
    /// here too so the caller sees the value that was actually used.
    /// Returns None on failure; the caller is expected to drop this host so the
    /// next call rebuilds the session from scratch.
    pub unsafe fn upscale(
        &self,
        src: &[u8],
        sw: u32,
        sh: u32,
        dw: u32,
        dh: u32,
        quality: i32,
    ) -> Option<Vec<u8>> {
        let quality = quality.clamp(0, 4);
        let mut out = vec![0_u8; (dw as usize) * (dh as usize) * 4];
        if (self.upscale)(
            src.as_ptr(),
            sw as i32,
            sh as i32,
            out.as_mut_ptr(),
            dw as i32,
            dh as i32,
            quality,
        ) == 1
        {
            Some(out)
        } else {
            None
        }
    }
}

impl Drop for VsrHost {
    fn drop(&mut self) {
        unsafe { (self.shutdown)() };
    }
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}
