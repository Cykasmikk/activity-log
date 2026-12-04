# Shows the modern Windows "Select folder" dialog (the Explorer-style one, not the old tree view)
# on top of other windows and prints the chosen path, or nothing if cancelled.
# Used by the viewer's Settings > "Browse…" button.
param([string]$Start = '', [string]$Title = 'Choose where Activity Log saves sessions')

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -Language CSharp @'
using System;
using System.Runtime.InteropServices;

public static class SpFolderPicker {
    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class FileOpenDialogRCW { }

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IFileOpenDialog {
        [PreserveSig] int Show(IntPtr hwnd);
        void SetFileTypes(); void SetFileTypeIndex(); void GetFileTypeIndex(); void Advise(); void Unadvise();
        void SetOptions(uint fos); void GetOptions(out uint fos);
        void SetDefaultFolder(IShellItem psi); void SetFolder(IShellItem psi);
        void GetFolder(); void GetCurrentSelection(); void SetFileName(); void GetFileName();
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
        void SetFileNameLabel(); void GetResult(out IShellItem ppsi);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem {
        void BindToHandler(); void GetParent();
        void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IShellItem ppv);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr CreateWindowEx(uint exStyle, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);

    const uint FOS_PICKFOLDERS = 0x20, FOS_FORCEFILESYSTEM = 0x40, FOS_PATHMUSTEXIST = 0x800;
    const uint SIGDN_FILESYSPATH = 0x80058000;

    public static string Pick(string start, string title) {
        // a hidden top-most owner so the dialog opens in front of the browser
        IntPtr owner = CreateWindowEx(0x00000008 /*WS_EX_TOPMOST*/ | 0x00000080 /*TOOLWINDOW*/, "STATIC", "", 0, 0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        try {
            SetForegroundWindow(owner);
            var dlg = (IFileOpenDialog)new FileOpenDialogRCW();
            uint opts; dlg.GetOptions(out opts);
            dlg.SetOptions(opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
            dlg.SetTitle(title);
            dlg.SetOkButtonLabel("Use this folder");
            if (!string.IsNullOrEmpty(start) && System.IO.Directory.Exists(start)) {
                IShellItem folder;
                try { SHCreateItemFromParsingName(start, IntPtr.Zero, typeof(IShellItem).GUID, out folder); dlg.SetFolder(folder); } catch { }
            }
            if (dlg.Show(owner) != 0) return null;          // cancelled
            IShellItem item; dlg.GetResult(out item);
            string path; item.GetDisplayName(SIGDN_FILESYSPATH, out path);
            return path;
        } finally { DestroyWindow(owner); }
    }
}
'@
$p = [SpFolderPicker]::Pick($Start, $Title)
if ($p) { [Console]::Out.Write($p) }
