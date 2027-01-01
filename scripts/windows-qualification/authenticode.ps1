param([Parameter(Mandatory)][string]$File, [Parameter(Mandatory)][string]$SignTool)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;

public static class EmbeddedTrust {
    [StructLayout(LayoutKind.Sequential)] struct FileInfo {
        public int size; public IntPtr name, handle, subject;
    }
    [StructLayout(LayoutKind.Sequential)] struct Settings {
        public int size, index, flags, secondary, verified; public IntPtr policy;
    }
    [StructLayout(LayoutKind.Sequential)] struct Data {
        public int size; public IntPtr callback, sip; public int ui, revoke, choice;
        public IntPtr file; public int action; public IntPtr state, url; public int flags, context; public IntPtr settings;
    }
    [StructLayout(LayoutKind.Sequential)] struct Signer {
        public int size; public uint timeLow, timeHigh; public int certificates; public IntPtr chain;
        public int type; public IntPtr info; public int error, counters; public IntPtr counterSigners, chainContext;
    }
    [StructLayout(LayoutKind.Sequential)] struct CertPrefix { public int size; public IntPtr cert; }
    [DllImport("wintrust.dll")] static extern int WinVerifyTrust(IntPtr window, ref Guid policy, ref Data data);
    [DllImport("wintrust.dll")] static extern IntPtr WTHelperProvDataFromStateData(IntPtr state);
    [DllImport("wintrust.dll")] static extern IntPtr WTHelperGetProvSignerFromChain(IntPtr provider, int index, bool counter, int counterIndex);
    static T Read<T>(IntPtr pointer) {
        if (pointer == IntPtr.Zero) throw new Exception("missing-trust-state");
        return (T)Marshal.PtrToStructure(pointer, typeof(T));
    }
    public sealed class Row { public int index; public string subject, fingerprint, timestamp; public bool selfIssued; }
    public static List<Row> Inspect(string path) {
        var result = new List<Row>();
        var policy = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
        var file = new FileInfo { size = Marshal.SizeOf(typeof(FileInfo)), name = Marshal.StringToHGlobalUni(path) };
        var settings = new Settings { size = Marshal.SizeOf(typeof(Settings)) };
        var data = new Data { size = Marshal.SizeOf(typeof(Data)), ui = 2, revoke = 1, choice = 1, flags = 0x80,
            file = Marshal.AllocHGlobal(file.size), settings = Marshal.AllocHGlobal(settings.size) };
        try {
            Marshal.StructureToPtr(file, data.file, false);
            int last = 0;
            for (int i = -1; i <= last; i++) {
                settings.index = Math.Max(i, 0); settings.flags = i < 0 ? 2 : 1;
                Marshal.StructureToPtr(settings, data.settings, false);
                data.action = 1; data.state = IntPtr.Zero;
                try {
                    int rc = WinVerifyTrust(new IntPtr(-1), ref policy, ref data);
                    if (rc != 0) throw new Exception("trust-" + rc.ToString("X8"));
                    settings = Read<Settings>(data.settings);
                    if (i < 0) { last = settings.secondary; continue; }
                    if (settings.verified != i) throw new Exception("wrong-signature-index");
                    var provider = WTHelperProvDataFromStateData(data.state);
                    var signer = Read<Signer>(WTHelperGetProvSignerFromChain(provider, 0, false, 0));
                    var stamp = Read<Signer>(WTHelperGetProvSignerFromChain(provider, 0, true, 0));
                    if (signer.error != 0 || signer.certificates < 1 || signer.counters < 1 ||
                        stamp.error != 0 || stamp.certificates < 1 || stamp.chainContext == IntPtr.Zero)
                        throw new Exception("invalid-timestamp-chain");
                    using (var cert = new X509Certificate2(Read<CertPrefix>(signer.chain).cert))
                    using (var hash = SHA256.Create()) {
                        result.Add(new Row { index = i, subject = cert.Subject, selfIssued = cert.Subject == cert.Issuer,
                            fingerprint = BitConverter.ToString(hash.ComputeHash(cert.RawData)).Replace("-", ""),
                            timestamp = DateTime.FromFileTimeUtc(((long)signer.timeHigh << 32) | signer.timeLow).ToString("o") });
                    }
                } finally { if (data.state != IntPtr.Zero) { data.action = 2; WinVerifyTrust(new IntPtr(-1), ref policy, ref data); } }
            }
        } finally { Marshal.FreeHGlobal(file.name); Marshal.FreeHGlobal(data.file); Marshal.FreeHGlobal(data.settings); }
        return result;
    }
}
'@
try { $rows = [EmbeddedTrust]::Inspect($File) }
catch {
    if ($_.Exception.GetBaseException().Message -in 'trust-80092012','trust-80092013','trust-800B010E') { exit 3 }
    throw 'embedded-trust-failed'
}
& $SignTool verify /pa /all /tw /v $File *> $null
if ($LASTEXITCODE -ne 0) { throw 'signtool-rejected' }
[Console]::Out.WriteLine((ConvertTo-Json -InputObject @($rows.ToArray()) -Compress))
