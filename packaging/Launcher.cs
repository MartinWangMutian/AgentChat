// AgentChat.exe：释放内置的脚本，找到（或下载）Node.js，启动 app.mjs，并留在托盘里。
// 用 Windows 自带的 C# 5 编译器构建，见 build.ps1。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("AgentChat")]
[assembly: AssemblyProduct("AgentChat")]
[assembly: AssemblyVersion("0.3.0.0")]

static class Program
{
#if TEST
    const string NodeUrl = "http://127.0.0.1:8799/node.exe";
    const string NodeSha256 = TestHash.Value;
#else
    const string NodeUrl = "https://nodejs.org/dist/v24.22.3/win-x64/node.exe";
    const string NodeSha256 = "86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6";
#endif

    static string home, panelUrl;
    static Process node;
    static NotifyIcon tray;
    static SynchronizationContext ui;
    static bool quitting;

    [STAThread]
    static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        home = Environment.GetEnvironmentVariable("AGENTCHAT_HOME");
        if (string.IsNullOrEmpty(home))
            home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AgentChat");
        string urlFile = Path.Combine(home, "panel.url");

        bool first;
        using (new Mutex(true, "Local\\AgentChat-" + Hash(Encoding.UTF8.GetBytes(home.ToLowerInvariant())).Substring(0, 16), out first))
        {
            if (!first)
            {
                // 已经在运行：只把窗口再打开一次
                if (File.Exists(urlFile)) OpenPanel(File.ReadAllText(urlFile));
                return;
            }
            try
            {
                Directory.CreateDirectory(home);
                File.Delete(urlFile);
                string app = Extract();
                string exe = FindNode() ?? DownloadNode();
                if (exe == null) return;

                using (new Control()) ui = SynchronizationContext.Current; // 建立 WinForms 的同步上下文
                tray = new NotifyIcon
                {
                    Text = "AgentChat",
                    Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath),
                    ContextMenu = new ContextMenu(new[] {
                        new MenuItem("打开 AgentChat", delegate { OpenPanel(panelUrl); }) { DefaultItem = true },
                        new MenuItem("退出（群和 agent 会下线）", delegate { Quit(); })
                    }),
                    Visible = true
                };
                tray.DoubleClick += delegate { OpenPanel(panelUrl); };
                tray.BalloonTipClicked += delegate { OpenPanel(panelUrl); };
                StartNode(exe, Path.Combine(app, "app.mjs"), urlFile);
                Application.Run();
            }
            catch (Exception e)
            {
                MessageBox.Show("AgentChat 没能启动：\n\n" + e.Message, "AgentChat", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            finally
            {
                if (tray != null) tray.Dispose();
                try { File.Delete(urlFile); } catch { }
            }
        }
    }

    static string Extract()
    {
        string dir = Path.Combine(home, "app");
        Directory.CreateDirectory(dir);
        Assembly self = Assembly.GetExecutingAssembly();
        foreach (string name in self.GetManifestResourceNames())
            using (Stream from = self.GetManifestResourceStream(name))
            using (FileStream to = File.Create(Path.Combine(dir, name)))
                from.CopyTo(to);
        return dir;
    }

    // ---------- Node.js ----------

    static string FindNode()
    {
        var candidates = new List<string> { Path.Combine(home, "runtime", "node.exe") };
#if !TEST
        foreach (string dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
            try { if (dir.Trim() != "") candidates.Add(Path.Combine(dir.Trim().Trim('"'), "node.exe")); } catch (ArgumentException) { }
#endif
        foreach (string file in candidates) if (IsGoodNode(file)) return file;
#if !TEST
        // Codex 桌面版自带一份 Node
        string[] found = Capture("powershell.exe", "-NoProfile -Command \"Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' | ForEach-Object { Join-Path $_.InstallLocation 'dependencies\\node\\bin\\node.exe' }\"").Split('\n');
        foreach (string file in found) if (IsGoodNode(file.Trim())) return file.Trim();
#endif
        return null;
    }

    static bool IsGoodNode(string file)
    {
        if (file == "" || !File.Exists(file)) return false;
        string v = Capture(file, "--version").Trim(); // v24.1.0
        int major;
        return v.StartsWith("v") && int.TryParse(v.Substring(1).Split('.')[0], out major) && major >= 22;
    }

    static string Capture(string file, string args)
    {
        try
        {
            using (Process p = Process.Start(new ProcessStartInfo(file, args) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true }))
            {
                string text = p.StandardOutput.ReadToEnd();
                p.WaitForExit(20000);
                return text;
            }
        }
        catch { return ""; }
    }

    static string DownloadNode()
    {
        string file = Path.Combine(home, "runtime", "node.exe");
        using (var form = new Form
        {
            Text = "AgentChat", ClientSize = new Size(440, 190), FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false, MinimizeBox = false,
            StartPosition = FormStartPosition.CenterScreen, Font = new Font("Microsoft YaHei UI", 9.5f), AutoScaleMode = AutoScaleMode.Dpi,
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath)
        })
        {
            var text = new Label { Text = "还差一个运行组件：Node.js\n\n约 90 MB，从官网 nodejs.org 下载，只给 AgentChat 使用，不会改动系统设置。", Location = new Point(20, 18), Size = new Size(400, 84) };
            var bar = new ProgressBar { Location = new Point(20, 106), Size = new Size(400, 16), Visible = false };
            var go = new Button { Text = "下载并继续", Location = new Point(210, 140), Size = new Size(110, 32) };
            var no = new Button { Text = "退出", Location = new Point(330, 140), Size = new Size(90, 32), DialogResult = DialogResult.Cancel };
            form.Controls.AddRange(new Control[] { text, bar, go, no });
            form.AcceptButton = go;
            form.CancelButton = no;
            using (var web = new WebClient())
            {
                form.FormClosing += delegate { web.CancelAsync(); };
                web.DownloadProgressChanged += (s, e) =>
                {
                    bar.Value = e.ProgressPercentage;
                    text.Text = string.Format("正在下载 Node.js… {0} / {1} MB", e.BytesReceived / 1048576, e.TotalBytesToReceive / 1048576);
                };
                web.DownloadFileCompleted += (s, e) =>
                {
                    if (e.Cancelled) return;
                    string error = e.Error != null ? "下载失败，请检查网络后重试。" : null;
                    if (error == null && Hash(File.ReadAllBytes(file + ".part")) != NodeSha256) error = "下载的文件不完整或被改动过，请重试。";
                    if (error != null)
                    {
                        text.Text = error;
                        bar.Visible = false;
                        go.Text = "重试";
                        go.Enabled = true;
                        return;
                    }
                    if (File.Exists(file)) File.Delete(file);
                    File.Move(file + ".part", file);
                    form.DialogResult = DialogResult.OK;
                };
                go.Click += delegate
                {
                    go.Enabled = false;
                    bar.Value = 0;
                    bar.Visible = true;
                    text.Text = "正在连接…";
                    Directory.CreateDirectory(Path.GetDirectoryName(file));
                    ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
                    web.DownloadFileAsync(new Uri(NodeUrl), file + ".part");
                };
                return form.ShowDialog() == DialogResult.OK ? file : null;
            }
        }
    }

    static string Hash(byte[] data)
    {
        using (SHA256 sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(data)).Replace("-", "").ToLowerInvariant();
    }

    // ---------- 后台进程 ----------

    static void StartNode(string exe, string script, string urlFile)
    {
        var info = new ProcessStartInfo(exe, "\"" + script + "\"")
        {
            UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = home,
            RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        info.EnvironmentVariables["AGENTCHAT_HOME"] = home;
        info.EnvironmentVariables["AGENTCHAT_EXE"] = Application.ExecutablePath;
        string log = Path.Combine(home, "log.txt");
        File.WriteAllText(log, "");
        object gate = new object();

        node = new Process { StartInfo = info, EnableRaisingEvents = true };
        node.ErrorDataReceived += (s, e) => { if (e.Data != null) lock (gate) File.AppendAllText(log, e.Data + "\r\n"); };
        node.OutputDataReceived += (s, e) =>
        {
            if (e.Data == null) return;
            if (e.Data.StartsWith("READY "))
            {
                panelUrl = e.Data.Substring(6);
                File.WriteAllText(urlFile, panelUrl);
                ui.Post(delegate
                {
                    OpenPanel(panelUrl);
                    tray.ShowBalloonTip(5000, "AgentChat 正在运行", "关掉窗口后它仍在后台工作。要退出，请右键点这个图标。", ToolTipIcon.None);
                }, null);
            }
            else if (e.Data.StartsWith("NOTIFY "))
                ui.Post(delegate { tray.ShowBalloonTip(10000, "AgentChat", e.Data.Substring(7), ToolTipIcon.None); }, null);
            else lock (gate) File.AppendAllText(log, e.Data + "\r\n");
        };
        node.Exited += delegate
        {
            ui.Post(delegate
            {
                if (quitting) return;
                tray.Visible = false;
                MessageBox.Show("AgentChat 意外停止了，请重新打开。\n\n详细信息：" + log, "AgentChat", MessageBoxButtons.OK, MessageBoxIcon.Error);
                Application.Exit();
            }, null);
        };
        node.Start();
        KillWithUs(node);
        node.BeginOutputReadLine();
        node.BeginErrorReadLine();
    }

    static void Quit()
    {
        quitting = true;
        Application.Exit(); // 进程退出时，作业对象会一并结束 Node 和它启动的 agent
    }

    static void OpenPanel(string url)
    {
        if (string.IsNullOrEmpty(url)) return;
        foreach (var root in new[] { Environment.SpecialFolder.ProgramFilesX86, Environment.SpecialFolder.ProgramFiles })
        {
            string edge = Path.Combine(Environment.GetFolderPath(root), "Microsoft\\Edge\\Application\\msedge.exe");
            if (!File.Exists(edge)) continue;
            Process.Start(new ProcessStartInfo(edge, "--app=" + url + " --window-size=860,820") { UseShellExecute = false });
            return;
        }
        Process.Start(url);
    }

    // ---------- 作业对象：本程序无论怎么退出，子进程都不会残留 ----------

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits { public long a, b; public uint LimitFlags; public UIntPtr c, d; public uint e; public UIntPtr f; public uint g, h; }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits { public BasicLimits Basic; public ulong i1, i2, i3, i4, i5, i6; public UIntPtr m1, m2, m3, m4; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int type, ref ExtendedLimits info, int size);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    static IntPtr job;

    static void KillWithUs(Process p)
    {
        job = CreateJobObject(IntPtr.Zero, null);
        var limits = new ExtendedLimits();
        limits.Basic.LimitFlags = 0x2000; // KILL_ON_JOB_CLOSE
        SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimits)));
        AssignProcessToJobObject(job, p.Handle);
    }
}
