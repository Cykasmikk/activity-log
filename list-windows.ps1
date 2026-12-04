# Lists the open application windows (like the "share a window" picker in Teams) as JSON for
# the activity-log viewer: process name, title, app icon and a small thumbnail of each window.
# Thumbnails/icons are base64 JPEG/PNG kept in memory only; nothing is written to disk.
#   powershell -NoProfile -ExecutionPolicy Bypass -File list-windows.ps1 [-NoThumbs]
param([switch]$NoThumbs, [int]$ThumbWidth = 320)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class SpWin {
    delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int idx);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int val, int size);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }

    public class Win { public long Handle; public uint Pid; public string Title; public bool Minimized; public int W, H; }

    public static List<Win> List() {
        var list = new List<Win>();
        EnumWindows((h, l) => {
            if (!IsWindowVisible(h)) return true;
            if (GetWindow(h, 4 /*GW_OWNER*/) != IntPtr.Zero) return true;              // dialogs, popups
            int ex = GetWindowLong(h, -20 /*GWL_EXSTYLE*/);
            if ((ex & 0x80 /*WS_EX_TOOLWINDOW*/) != 0) return true;
            int cloaked; if (DwmGetWindowAttribute(h, 14 /*DWMWA_CLOAKED*/, out cloaked, 4) == 0 && cloaked != 0) return true;
            int len = GetWindowTextLength(h); if (len == 0) return true;
            var sb = new StringBuilder(len + 1); GetWindowText(h, sb, sb.Capacity);
            RECT r; GetWindowRect(h, out r);
            bool min = IsIconic(h);
            if (!min && (r.R - r.L < 80 || r.B - r.T < 60)) return true;                // tiny / offscreen helpers
            uint pid; GetWindowThreadProcessId(h, out pid);
            list.Add(new Win { Handle = h.ToInt64(), Pid = pid, Title = sb.ToString(), Minimized = min, W = r.R - r.L, H = r.B - r.T });
            return true;
        }, IntPtr.Zero);
        return list;
    }

    static string Jpeg(Bitmap bmp, long q) {
        var enc = Array.Find(ImageCodecInfo.GetImageEncoders(), c => c.MimeType == "image/jpeg");
        var ps = new EncoderParameters(1); ps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, q);
        using (var ms = new MemoryStream()) { bmp.Save(ms, enc, ps); return Convert.ToBase64String(ms.ToArray()); }
    }

    // Renders the window itself (works when covered by other windows; not when minimized).
    public static string Thumb(long handle, int width) {
        var h = new IntPtr(handle);
        RECT r; if (!GetWindowRect(h, out r)) return null;
        int w = r.R - r.L, ht = r.B - r.T; if (w <= 0 || ht <= 0) return null;
        using (var full = new Bitmap(w, ht, PixelFormat.Format32bppArgb)) {
            using (var g = Graphics.FromImage(full)) {
                IntPtr hdc = g.GetHdc();
                bool ok = PrintWindow(h, hdc, 2 /*PW_RENDERFULLCONTENT*/);
                g.ReleaseHdc(hdc);
                if (!ok) return null;
            }
            int tw = Math.Min(width, w), th = Math.Max(1, (int)Math.Round((double)ht * tw / w));
            using (var small = new Bitmap(tw, th)) {
                using (var g = Graphics.FromImage(small)) {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.DrawImage(full, 0, 0, tw, th);
                }
                return Jpeg(small, 70);
            }
        }
    }

    public static string Icon(string exe) {
        try {
            using (var ico = System.Drawing.Icon.ExtractAssociatedIcon(exe))
            using (var bmp = ico.ToBitmap())
            using (var ms = new MemoryStream()) { bmp.Save(ms, ImageFormat.Png); return Convert.ToBase64String(ms.ToArray()); }
        } catch { return null; }
    }
}
'@

# Shell / system surfaces that aren't "applications" you'd pick to record.
$skipProc = 'TextInputHost', 'ShellExperienceHost', 'StartMenuExperienceHost', 'SearchHost', 'LockApp', 'SystemSettingsBroker', 'NVIDIA Overlay'
$skipTitle = '^(Program Manager|Windows Input Experience|Microsoft Text Input Application|Settings)$'

$icons = @{}
$out = foreach ($w in [SpWin]::List()) {
    $p = Get-Process -Id $w.Pid -ErrorAction SilentlyContinue
    if (-not $p -or $skipProc -contains $p.ProcessName -or $w.Title -match $skipTitle) { continue }
    $exe = try { $p.Path } catch { $null }
    $desc = try { $p.MainModule.FileVersionInfo.FileDescription } catch { $null }
    $key = $p.ProcessName.ToLower()
    if ($exe -and -not $icons.ContainsKey($key)) { $icons[$key] = [SpWin]::Icon($exe) }
    [pscustomobject]@{
        process   = "$($p.ProcessName).exe"
        name      = if ($desc) { $desc } else { $p.ProcessName }
        title     = $w.Title
        minimized = $w.Minimized
        icon      = $icons[$key]
        thumb     = if ($NoThumbs -or $w.Minimized) { $null } else { try { [SpWin]::Thumb($w.Handle, $ThumbWidth) } catch { $null } }
    }
}
ConvertTo-Json -InputObject @($out) -Depth 3 -Compress
