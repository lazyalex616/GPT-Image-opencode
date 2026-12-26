// Windows manager for account status, agent deployment and usage.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Json = System.Collections.Generic.Dictionary<string, object>;

namespace GptImageHub
{
    static class Program
    {
        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

        [STAThread]
        static int Main(string[] args)
        {
#if OFFLINE
            // The pipe child has no desktop or attached console on a hosted runner.
            if (args.Length == 1 && args[0] == "--pipe-test") return Preview.PipeTest();
#endif
            SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
#if OFFLINE
            if (args.Length != 1) return 2;
            try { return Preview.Run(args[0]); }
            catch (Exception ex) { Console.Error.WriteLine(ex.GetType().Name + " " + ex.Message); return 1; }
#else
            Application.Run(new HubForm());
            return 0;
#endif
        }
    }

    // Only display text is localized. Command names, IDs, paths and JSON stay unchanged.
    static class Ui
    {
        internal static bool Chinese
        {
            get { return CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh"; }
        }

        internal static CultureInfo Locale
        {
            get { return CultureInfo.GetCultureInfo(Chinese ? "zh-CN" : "en-US"); }
        }

        internal static string T(string zh, string en) { return Chinese ? zh : en; }

        internal static string Format(string zh, string en, params object[] args)
        {
            return String.Format(Locale, T(zh,en), args);
        }

        internal static string Agents(int count)
        {
            return Format("{0} 个 Agent",count == 1 ? "{0} agent" : "{0} agents",count);
        }

        internal static string Time(DateTime local, bool compact)
        {
            string style = compact ? T("M月d日 HH:mm","MMM d, HH:mm") : T("yyyy-MM-dd HH:mm","MMM d, yyyy HH:mm");
            return local.ToString(style,Locale);
        }

        internal static string Stamp(DateTime local)
        {
            return Format("最近查询  {0}  ·  本机时间","Last checked  {0}  ·  Local time",Time(local,false));
        }

        internal static string Name(Json target)
        {
            switch (Hub.Field(target,"id"))
            {
                case "doubao": return T("豆包工作","Doubao Work");
                case "trae-cn": return T("TRAE 国内版","TRAE China");
                default: return Hub.Field(target,"name");
            }
        }

        // Current CLIs send reasonCode. Earlier previews sent only the Chinese description.
        internal static readonly Dictionary<string,string[]> Reasons = new Dictionary<string,string[]> {
            {"import",new [] {"需导出后按客户端要求导入","Export the skill and import it in the app."}},
            {"missing",new [] {"未检测到客户端","App not detected."}},
            {"protected",new [] {"存在同名文件或登记限制，已保护","An existing file or registry rule prevents installation."}},
            {"conflict",new [] {"专用目录已有同名技能","This agent already has a skill with the same name."}},
            {"unsafe",new [] {"专用目录不可用","This agent's skill folder is unavailable."}},
            {"update",new [] {"可更新","Update available."}},
            {"installed",new [] {"已部署","Installed."}},
            {"link",new [] {"可链接共享技能","Can link to the shared skill."}},
            {"install",new [] {"可部署共享技能","Ready to install the shared skill."}},
            {"current",new [] {"已是当前版本","Already up to date."}},
            {"unavailable",new [] {"无法部署","Installation unavailable."}},
            {"runtimeFailed",new [] {"共享组件安装或校验失败","Could not install or verify the shared tools."}},
            {"linkFailed",new [] {"共享组件已安装，专用目录链接失败","Shared tools installed. Could not link this agent's folder."}}
        };

        internal static string ReasonCode(Json row)
        {
            string code = Hub.Field(row,"reasonCode");
            if (Reasons.ContainsKey(code)) return code;
            string legacy = Hub.Field(row,"reason");
            foreach (var item in Reasons)
                if (item.Value[0] == legacy) return item.Key;
            return code.Length == 0 && legacy.Length == 0 ? "" : "unavailable";
        }

        internal static string Reason(Json row)
        {
            string[] entry;
            return Reasons.TryGetValue(ReasonCode(row),out entry) ? T(entry[0],entry[1]) : "";
        }
    }

    static class Hub
    {
        // Never launch the Hub by searching a project directory or PATH.
        internal static readonly string Exe = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "gpt-image-hub.exe");
        internal static bool Installed { get { return File.Exists(Exe); } }

        internal static bool Flag(Json data, string key)
        {
            object value;
            return data.TryGetValue(key, out value) && value is bool && (bool)value;
        }

        internal static string Field(Json data, string key)
        {
            object value;
            return data.TryGetValue(key, out value) && value != null ?
                Convert.ToString(value, CultureInfo.InvariantCulture) : "";
        }

        internal static Json Object(Json data, string key)
        {
            object value;
            return data.TryGetValue(key, out value) && value is Json ? (Json)value : new Json();
        }

        internal static Json[] Rows(Json data, string key)
        {
            object value;
            if (!data.TryGetValue(key, out value) || !(value is System.Collections.IList))
                throw new Failure(Ui.T("没有收到完整的清单，请检查配套 CLI。","Incomplete list. Check the companion CLI."));
            var rows = ((System.Collections.IList)value).Cast<object>().ToArray();
            if (rows.Any(row => !(row is Json) || String.IsNullOrWhiteSpace(Field((Json)row,"id"))) ||
                rows.Select(row => Field((Json)row,"id")).Distinct().Count() != rows.Length)
                throw new Failure(Ui.T("检测到无效或重复的目标，未能核实状态。请重新扫描。","Invalid or duplicate agents. Scan again to verify the list."));
            return rows.Cast<Json>().ToArray();
        }

        internal static bool Eligible(Json target)
        {
            return Flag(target,"detected") && Flag(target,"canInstall") &&
                (!Flag(target,"installed") || Flag(target,"update"));
        }

        internal static bool IsLocal(string path)
        {
            if (String.IsNullOrEmpty(path) || path.Length < 3 || path[1] != ':' ||
                (path[2] != '\\' && path[2] != '/')) return false;
            try {
                var drive = new DriveInfo(path.Substring(0, 1)).DriveType;
                return drive == DriveType.Fixed || drive == DriveType.Removable;
            }
            catch (ArgumentException) { return false; }
            catch (IOException) { return false; }
            catch (UnauthorizedAccessException) { return false; }
        }

        internal static string QuoteDirectory(string path)
        {
            // A root directory ends in a backslash, which must not escape the closing quote.
            return "\"" + path.TrimEnd('\\') + new string('\\', (path.Length - path.TrimEnd('\\').Length) * 2) + "\"";
        }

        internal sealed class Failure : Exception
        {
            internal Failure(string text) : base(text) {}
        }

        // Never echo raw stdout, stderr, command lines or exception data into the UI.
        static Failure Classify(string command)
        {
            if (command.StartsWith("key ", StringComparison.Ordinal))
                return new Failure(Ui.T("保存失败，请检查密钥和凭据管理器。","Could not save the key. Check the key and Windows Credential Manager."));
            if (command.StartsWith("skill ", StringComparison.Ordinal))
                return new Failure(Ui.T("导出失败，请检查目录权限和同名文件。","Export failed. Check folder permissions and existing files."));
            if (command == "agents scan") return new Failure(Ui.T("扫描失败，请重新扫描或导出技能包。","Scan failed. Scan again or export the skill."));
            if (command == "agents deploy --stdin") return new Failure(Ui.T("部署结果未知，请重新扫描，确认当前安装状态。","Could not verify installation. Scan again to check."));
            if (command == "quota") return new Failure(Ui.T("暂时无法读取额度。请检查登录状态后手动刷新。","Usage unavailable. Check your sign-in and refresh."));
            return new Failure(Ui.T("无法读取账号状态，请检查配套 CLI。","Could not read account status. Check the companion CLI."));
        }

        // Only export the known payload. Never archive user files or runtime state.
        internal static void Archive(string parent)
        {
            string source = Path.Combine(parent,"gpt-image-hub");
            string output = Path.Combine(parent,"gpt-image-hub.zip");
            using (var result = new MemoryStream()) {
                using (var archive = new ZipArchive(result,ZipArchiveMode.Create,true)) {
                    foreach (string file in new [] { "SKILL.md", "bin/gpt-image-hub.exe", "bin/gpt-image.exe",
                        "bin/LICENSE", "bin/NOTICE.md", "bin/THIRD-PARTY.txt" }) {
                        string path = Path.Combine(source,file);
                        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw new IOException();
                        using (var input = File.OpenRead(path))
                        using (var entry = archive.CreateEntry("gpt-image-hub/"+file).Open())
                            input.CopyTo(entry);
                    }
                }
                using (var target = new FileStream(output,FileMode.CreateNew,FileAccess.Write,FileShare.None))
                    result.WriteTo(target);
            }
        }

        internal static Task<Json> Call(string command, string input, bool requireJson)
        {
            return Task.Run(delegate {
#if OFFLINE
                if (command != "--pipe-test") throw new InvalidOperationException("No CLI calls in preview mode");
                var target = Application.ExecutablePath;
#else
                if (!Installed) throw new Failure(Ui.T("未找到配套 CLI。请将 gpt-image-hub.exe 放在同一目录。","Place gpt-image-hub.exe in the same folder as this app."));
                var target = Exe;
#endif
                var info = new ProcessStartInfo(target, command) {
                    WorkingDirectory = AppDomain.CurrentDomain.BaseDirectory,
                    UseShellExecute = false, CreateNoWindow = true,
                    RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
                };
#if OFFLINE
                info.EnvironmentVariables.Clear();
                info.EnvironmentVariables["SystemRoot"] = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
#else
                info.EnvironmentVariables.Remove("OPENAI_API_KEY");
#endif
                using (var child = Process.Start(info))
                {
                    Task<string> stdout = child.StandardOutput.ReadToEndAsync();
                    Task<string> stderr = child.StandardError.ReadToEndAsync();
                    byte[] raw = new UTF8Encoding(false, true).GetBytes(input ?? "");
                    try
                    {
                        child.StandardInput.BaseStream.Write(raw, 0, raw.Length);
                    }
                    finally
                    {
                        Array.Clear(raw, 0, raw.Length);
                        child.StandardInput.BaseStream.Close();
                    }
                    child.WaitForExit();
                    Task.WaitAll(stdout, stderr);
#if OFFLINE
                    if (child.ExitCode != 0) throw new InvalidOperationException("UTF-8 pipe fixture exited " + child.ExitCode);
#else
                    if (child.ExitCode != 0) throw Classify(command);
#endif
                    if (!requireJson) return new Json();
                    Json result = new JavaScriptSerializer { MaxJsonLength = 65536 }.Deserialize<Json>(stdout.Result);
                    if (result == null) throw new Failure(Ui.T("没有收到有效回执，操作结果尚未确认。","No valid response. The result is unconfirmed."));
                    return result;
                }
            });
        }
    }

    static class Ink
    {
        public static readonly Color Navy = Color.FromArgb(20, 32, 55);
        public static readonly Color Body = Color.FromArgb(28, 43, 70);
        public static readonly Color Muted = Color.FromArgb(85, 100, 126);
        public static readonly Color Pale = Color.FromArgb(172, 191, 218);
        public static readonly Color Line = Color.FromArgb(215, 222, 233);
        public static readonly Color Fog = Color.FromArgb(244, 247, 251);
        public static readonly Color Accent = Color.FromArgb(44, 94, 225);
        public static readonly Color Good = Color.FromArgb(0, 116, 90);
        public static readonly Color Error = Color.FromArgb(169, 62, 38);

        public static GraphicsPath Round(Rectangle r, int radius)
        {
            int d = radius * 2;
            var p = new GraphicsPath();
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        public static void Mark(Graphics g, float x, float y, float size)
        {
            GraphicsState state = g.Save();
            g.TranslateTransform(x, y);
            g.ScaleTransform(size / 40f, size / 40f);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using (var tile = Round(new Rectangle(0, 0, 40, 40), 11))
            using (var grad = new LinearGradientBrush(new Rectangle(0, 0, 40, 40), Color.FromArgb(102, 159, 255), Accent, 55f))
                g.FillPath(grad, tile);
            using (var sky = new SolidBrush(Color.FromArgb(174, 224, 255)))
                g.FillPolygon(sky, new [] { new Point(7,29), new Point(16,15), new Point(27,29) });
            g.FillPolygon(Brushes.White, new [] { new Point(14,29), new Point(24,18), new Point(33,29) });
            g.FillEllipse(Brushes.White, 23, 8, 7, 7);
            g.Restore(state);
        }
    }

    sealed class ActionButton : Button
    {
        internal bool Primary;
        internal bool SelectedNav;
        internal int NavIcon = -1;
        bool Nav { get { return NavIcon >= 0; } }
        internal int Radius;
        private bool hover;

        public ActionButton() { FlatStyle = FlatStyle.Flat; FlatAppearance.BorderSize = 0; Cursor = Cursors.Hand; }
        protected override void OnTextChanged(EventArgs e) { base.OnTextChanged(e); AccessibleName = Text; }
        protected override void OnMouseEnter(EventArgs e) { hover = true; Invalidate(); base.OnMouseEnter(e); }
        protected override void OnMouseLeave(EventArgs e) { hover = false; Invalidate(); base.OnMouseLeave(e); }

        protected override void OnPaint(PaintEventArgs e)
        {
            Color fill = Primary ? Ink.Accent : Color.White;
            Color text = Primary ? Color.White : Ink.Body;
            if (Nav)
            {
                fill = SelectedNav ? Color.FromArgb(50, 72, 112) : Ink.Navy;
                text = SelectedNav ? Color.White : Ink.Pale;
            }
            if (hover && Enabled)
                fill = Nav ? Color.FromArgb(56, 78, 119) : Primary ? Color.FromArgb(33, 75, 202) : Ink.Fog;
            if (!Enabled)
            {
                text = Color.FromArgb(137, 149, 172);
                if (!Nav) fill = Ink.Fog;
            }
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            using (var path = Ink.Round(new Rectangle(0,0,Width-1,Height-1), Radius))
            using (var brush = new SolidBrush(fill))
            using (var pen = new Pen((Primary || Nav) ? fill : Ink.Line))
            {
                e.Graphics.FillPath(brush, path);
                e.Graphics.DrawPath(pen, path);
            }
            var area = ClientRectangle;
            if (Nav)
            {
                GraphicsState state = e.Graphics.Save();
                float unit = Height / 41f;
                e.Graphics.TranslateTransform(13 * unit,12.5f * unit);
                e.Graphics.ScaleTransform(unit,unit);
                using (var pen = new Pen(text,1.45f) { LineJoin=LineJoin.Round, StartCap=LineCap.Round, EndCap=LineCap.Round })
                {
                    if (NavIcon == 0)
                    {
                        for (int i=0;i<4;i++) e.Graphics.DrawRectangle(pen,1+(i%2)*8,1+(i/2)*8,5,5);
                    }
                    else if (NavIcon == 1)
                    {
                        e.Graphics.DrawEllipse(pen,5,1,6,6);
                        e.Graphics.DrawArc(pen,2,10,12,10,180,180);
                    }
                    else
                    {
                        pen.Width=2.6f;
                        e.Graphics.DrawLine(pen,3,14,3,9);
                        e.Graphics.DrawLine(pen,8,14,8,2);
                        e.Graphics.DrawLine(pen,13,14,13,6);
                    }
                }
                e.Graphics.Restore(state);
                area.X = (int)(35*unit);
                area.Width -= area.X;
            }
            TextRenderer.DrawText(e.Graphics, Text, Font, area, text,
                TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix |
                (Nav ? TextFormatFlags.Left : TextFormatFlags.HorizontalCenter));
            if (Focused && ShowFocusCues) ControlPaint.DrawFocusRectangle(e.Graphics, Rectangle.Inflate(ClientRectangle, -4, -4), text, fill);
        }
    }

    sealed class Entry : Panel
    {
        public TextBox Box;
        readonly int edge;
        public Entry(int pad)
        {
            edge = pad;
            BackColor = Color.White;
            Box = new TextBox { BorderStyle = BorderStyle.None };
            Controls.Add(Box);
            Box.GotFocus += delegate { Invalidate(); };
            Box.LostFocus += delegate { Invalidate(); };
            SetStyle(ControlStyles.OptimizedDoubleBuffer, true);
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            if (Box == null) return;
            int y = Box.Multiline ? edge : Math.Max(1, (Height - Box.PreferredHeight) / 2);
            Box.SetBounds(edge, y, Width - edge * 2, Height - y * 2);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            using (var pen = new Pen(Box.Focused ? Ink.Accent : Ink.Line, Box.Focused ? 1.6f : 1f))
            using (var path = Ink.Round(new Rectangle(1,1,Width-3,Height-3), edge - 2))
                e.Graphics.DrawPath(pen, path);
        }
    }

    sealed class HubForm : Form
    {
        const int PageWidth = 482;
        readonly float scale;
        readonly Panel side;
        Panel targets, track, bar;
        readonly Panel[] pages = new Panel[3];
        readonly ActionButton[] tabs = new ActionButton[3];
        readonly Dictionary<int, Font> fonts = new Dictionary<int, Font>();
        readonly Dictionary<string, CheckBox> boxes = new Dictionary<string, CheckBox>();
        readonly ToolTip help = new ToolTip { AutoPopDelay=15000, InitialDelay=300 };
        readonly Label[] windows = new Label[2], percents = new Label[2], resets = new Label[2];
        readonly Label[] totals = new Label[4];
        Label subInfo, apiInfo, accountHint, storageInfo, notice, summary, guidance;
        Label plan, remainingTitle, resetTitle, imageRemaining, imageReset, usageHint, stamp;
        Entry secret;
        ActionButton login, keyButton, install;
        Json[] agents = new Json[0];
        bool signedIn, storedKey, fromEnv, statusKnown, busy, quotaRead, scanned, managed, readingStatus;
        int page;

        int S(int n) { return (int)Math.Round(scale * n); }
        Font Face(int size, bool bold)
        {
            int key = size * 2 + (bold ? 1 : 0);
            if (!fonts.ContainsKey(key))
                fonts[key] = new Font(Ui.T("Microsoft YaHei UI","Segoe UI"), size * scale, bold ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Pixel);
            return fonts[key];
        }

        T Place<T>(Control parent, T item, int x, int y, int width, int height) where T : Control
        {
            item.SetBounds(S(x), S(y), S(width), S(height));
            parent.Controls.Add(item);
            return item;
        }

        Label Copy(Control host, string text, int x, int y, int w, int h, int pt, Color color, bool bold)
        {
            return Place(host, new Label { Text = text, Font = Face(pt, bold), ForeColor = color,
                TextAlign = ContentAlignment.MiddleLeft, AutoEllipsis = true, UseMnemonic = false }, x, y, w, h);
        }

        Label Caption(Control host, string text, int x, int y, int w)
        {
            return Copy(host, text, x, y, w, 22, 13, Ink.Body, true);
        }

        void Rule(Control host, int y)
        {
            Place(host, new Panel { BackColor = Ink.Line }, 0, y, PageWidth, 1);
        }

        ActionButton ButtonFor(Control host, string text, int x, int y, int w, int h, bool primary, EventHandler handle)
        {
            var b = new ActionButton { Text = text, Font = Face(13, true), Primary = primary, Radius = S(7), AccessibleName = text };
            b.Click += handle;
            return Place(host, b, x, y, w, h);
        }

        Label RightLabel(Control host, string text, int x, int y, int w, int h, int pt, Color color, bool bold)
        {
            var label = Copy(host,text,x,y,w,h,pt,color,bold);
            label.TextAlign = ContentAlignment.MiddleRight;
            return label;
        }

        [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr value);
        static Icon WindowIcon()
        {
            using (var bmp = new Bitmap(64,64))
            {
                using (Graphics g = Graphics.FromImage(bmp)) Ink.Mark(g, 0, 0, 64);
                IntPtr h = bmp.GetHicon();
                try { return (Icon)Icon.FromHandle(h).Clone(); }
                finally { DestroyIcon(h); }
            }
        }

        internal HubForm(float previewScale = 0)
        {
            AutoScaleMode = AutoScaleMode.None;
            using (Graphics g = CreateGraphics()) scale = previewScale > 0 ? previewScale : g.DpiX / 96f;
            if (previewScale == 0)
            {
                Rectangle area = Screen.FromPoint(Cursor.Position).WorkingArea;
                float fit = Math.Min((area.Width - 24) / 684f, (area.Height - 70) / 558f);
                scale = Math.Max(.85f, Math.Min(scale, fit));
            }
            SuspendLayout();
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(S(684), S(558));
            Text = "GPT-Image Hub";
            Icon = WindowIcon();
            BackColor = Color.White;
            ForeColor = Ink.Body;
            Font = Face(13, false);
            DoubleBuffered = true;
            side = Place(this, new Panel { BackColor = Ink.Navy }, 0, 0, 154, 558);
            side.Paint += delegate(object o, PaintEventArgs e) { Ink.Mark(e.Graphics,S(18),S(24),S(35)); };
            Copy(side, "GPT-Image", 57, 20, 96, 26, 15, Color.White, true);
            Copy(side, "H U B", 58, 43, 80, 18, 11, Ink.Pale, true);
            string[] nav = { Ui.T("Agent 部署","Agents"), Ui.T("账号连接","Accounts"), Ui.T("额度与用量","Usage") };
            for (int i=0; i<3; i++)
            {
                int n = i;
                tabs[i] = ButtonFor(side, nav[i], 11, 98+i*49, 132, 41, false, delegate { Switch(n); });
                tabs[i].NavIcon = i;
                pages[i] = Place(this, new Panel { BackColor = Color.White, Visible = false }, 178, 18, PageWidth, 455);
            }
            Place(side, new Panel { BackColor = Color.FromArgb(56, 72, 100) }, 18, 417, 118, 1);
            Copy(side, "ChatGPT", 16, 434, 116, 22, 13, Color.White, true);
            subInfo = Copy(side, Ui.T("正在检查","Checking…"), 16, 455, 126, 20, 12, Ink.Pale, false);
            Copy(side, "OpenAI API", 16, 488, 116, 22, 13, Color.White, true);
            apiInfo = Copy(side, Ui.T("正在检查","Checking…"), 16, 509, 126, 20, 12, Ink.Pale, false);
            BuildAgents(pages[0]);
            BuildAccounts(pages[1]);
            BuildQuota(pages[2]);
            Place(this, new Panel { BackColor = Ink.Line }, 178, 478, PageWidth, 1);
            notice = Copy(this, "", 178, 489, PageWidth, 54, 12, Ink.Muted, false);
            install = ButtonFor(this, Ui.T("安装所选","Install"), 512, 496, 148, 41, true, Deploy);
            install.Enabled = false;
            Switch(0);
            ResumeLayout();
#if !OFFLINE
            Shown += async delegate {
                var account = RefreshStatus();
                await RefreshScan();
                await account;
            };
#endif
            FormClosing += delegate(object o, FormClosingEventArgs e) {
                if (busy && e.CloseReason == CloseReason.UserClosing)
                {
                    e.Cancel = true;
                    WindowState = FormWindowState.Minimized;
                }
            };
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                if (Icon != null) Icon.Dispose();
                help.Dispose();
                foreach (var f in fonts.Values) f.Dispose();
            }
            base.Dispose(disposing);
        }

        void BuildAccounts(Panel p)
        {
            Copy(p, Ui.T("账号连接","Accounts"), 0, 0, PageWidth, 38, 23, Ink.Body, true);
            Copy(p, Ui.T("可同时连接 ChatGPT 订阅和 OpenAI API，两者分别计费。","ChatGPT and the OpenAI API can both be connected. Billing is separate."), 0, 42, PageWidth, 28, 13, Ink.Muted, false);
            Caption(p, Ui.T("ChatGPT 订阅","ChatGPT subscription"), 0, 93, 290);
            accountHint = Copy(p, "", 0, 116, 332, 49, 13, Ink.Muted, false);
            login = ButtonFor(p, Ui.T("登录 Codex","Sign in"), 350, 111, 132, 38, false, Login);
            Rule(p, 192);
            Caption(p, Ui.T("OpenAI API Key","OpenAI API key"), 0, 217, 310);
            storageInfo = Copy(p, "", 0, 242, PageWidth, 42, 13, Ink.Muted, false);
            secret = Place(p,new Entry(S(9)),0,293,332,39);
            secret.Box.AccessibleName = Ui.T("OpenAI API Key","OpenAI API key");
            secret.Box.Font = Face(14,false);
            secret.Box.UseSystemPasswordChar = true;
            secret.Box.MaxLength = 2048;
            secret.Box.ContextMenu = new ContextMenu();
            secret.Box.ContextMenu.MenuItems.Add(Ui.T("粘贴","Paste"), delegate { secret.Box.Paste(); });
            secret.Box.ContextMenu.MenuItems.Add(Ui.T("清空","Clear"), delegate { secret.Box.Clear(); secret.Box.ClearUndo(); });
            secret.Box.ImeMode = ImeMode.Disable;
            keyButton = ButtonFor(p, Ui.T("保存密钥","Save key"), 350, 293, 132, 39, true, SaveKey);
            Copy(p, Ui.T("密钥仅通过标准输入交给 Hub，保存至本机 Windows 凭据管理器。","Hub receives your key via standard input and saves it in Windows Credential Manager."), 0, 338, PageWidth, 46, 12, Ink.Muted, false);
            ButtonFor(p, Ui.T("刷新连接状态","Refresh status"), 0, 410, 135, 38, false, async delegate { await RefreshStatus(); });
            login.Enabled = secret.Enabled = keyButton.Enabled = false;
        }

        void BuildAgents(Panel p)
        {
            Copy(p, Ui.T("Agent 部署","Agents"), 0, 0, 258, 38, 23, Ink.Body, true);
            ButtonFor(p, Ui.T("重新扫描","Scan again"), 375, 1, 107, 35, false, async delegate { await RefreshScan(); });
            summary = Copy(p, Ui.T("正在检测本机上的 Agent…","Looking for agents on this PC…"), 0, 43, PageWidth, 26, 13, Ink.Muted, false);
            Rule(p, 78);
            targets = Place(p, new Panel { AutoScroll=true, AccessibleName=Ui.T("部署目标","Installation targets") }, 0, 82, PageWidth, 300);
            Rule(p, 386);
            guidance = Copy(p, Ui.T("共享目录中的技能也可被其他兼容客户端发现。","Other compatible agents can discover shared skills."), 0, 392, 346, 60, 12, Ink.Muted, false);
            ButtonFor(p, Ui.T("导出技能包","Export skill"), 359, 403, 123, 36, false, Export);
        }

        void AddTarget(Json target, int y, int width, Json receipt)
        {
            string id = Hub.Field(target,"id"), name = Ui.Name(target);
            bool detected = Hub.Flag(target,"detected"), installed = Hub.Flag(target,"installed");
            bool allowed = Hub.Eligible(target), update = Hub.Flag(target,"update");
            var row = Place(targets,new Panel(),0,y,width,59);
            var check = Place(row,new CheckBox { AccessibleName=name, Enabled=allowed, Text="",
                CheckAlign=ContentAlignment.MiddleCenter, UseVisualStyleBackColor=false }, 2, 9, 33, 42);
            boxes.Add(id,check);
            var title = Copy(row,name,40,4,width-169,25,14, detected ? Ink.Body : Ink.Muted,true);
            var badge = RightLabel(row,"",width-132,4,120,25,12,Ink.Muted,true);
            badge.Text = !detected ? Ui.T("未检测到","Not detected") : allowed ? update ? Ui.T("可更新","Update available") : Ui.T("可安装","Ready to install") :
                installed && !update ? Ui.T("已安装","Installed") : Ui.T("暂不可安装","Unavailable");
            badge.ForeColor = allowed ? Ink.Accent : installed && detected && !update ? Ink.Good : Ink.Muted;
            string path = Hub.Field(target,"path");
            string reason = Ui.Reason(target);
            if (detected && !allowed && String.IsNullOrWhiteSpace(path) && Ui.ReasonCode(target) == "import")
                badge.Text = Ui.T("手动导入","Manual import");
            if (receipt != null)
            {
                bool success = Hub.Flag(receipt,"success");
                badge.Text = success ? Ui.T("部署成功","Installed") : Ui.T("未完成","Incomplete");
                badge.ForeColor = success ? Ink.Good : Ink.Error;
                if (!success) reason = Ui.Reason(receipt);
            }
            string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile).TrimEnd('\\');
            if (home.Length > 0 && path.StartsWith(home+"\\", StringComparison.OrdinalIgnoreCase)) path = "~"+path.Substring(home.Length);
            string line = !String.IsNullOrEmpty(reason) && (!allowed || receipt != null) ? reason : path;
            if (String.IsNullOrWhiteSpace(line)) line = detected ? Ui.T("安装位置由 Hub 管理","Hub manages the install location") : Ui.T("未找到可用的客户端","No compatible app found");
            var detail = Copy(row,line,40,28,width-52,23,12,Ink.Muted,false);
            string hint = String.Join("\n",new [] {path,reason}.Where(s => !String.IsNullOrWhiteSpace(s)).Distinct());
            foreach (var item in new Control[] { row, title, badge, detail })
            {
                if (hint.Length > 0) help.SetToolTip(item,hint);
                if (!allowed) continue;
                item.Cursor = Cursors.Hand;
                item.Click += delegate { check.Checked = !check.Checked; };
            }
            check.CheckedChanged += delegate {
                row.BackColor = check.Checked ? Color.FromArgb(234,241,255) : Color.White;
                UpdateSelection();
            };
            Place(row,new Panel {BackColor=Ink.Line},0,58,width,1);
        }

        void DisplayTargets(Json data, Json[] receipts)
        {
            Json[] items = Hub.Rows(data,"targets");
            if (items.Any(t => String.IsNullOrWhiteSpace(Hub.Field(t,"name")) ||
                !new [] {"detected","installed","canInstall","update"}.All(k => t.ContainsKey(k) && t[k] is bool)))
                throw new Hub.Failure(Ui.T("客户端清单不完整，请重新扫描。","Incomplete agent list. Scan again."));
            agents = items.OrderByDescending(t => Hub.Flag(t,"detected")).ToArray();
            managed = Hub.Flag(data,"managed");
            scanned = true;
            targets.SuspendLayout();
            try
            {
                help.RemoveAll();
                boxes.Clear();
                while (targets.Controls.Count != 0) targets.Controls[0].Dispose();
                targets.AutoScrollPosition = Point.Empty;
                int w = agents.Length > 5 ? PageWidth - (int)Math.Ceiling(SystemInformation.VerticalScrollBarWidth / scale) - 4 : PageWidth;
                for (int i = 0; i < agents.Length; i++)
                {
                    string id = Hub.Field(agents[i],"id");
                    AddTarget(agents[i],i*60,w,receipts.FirstOrDefault(r => Hub.Field(r,"id") == id));
                }
                if (agents.Length == 0)
                    Copy(targets,Ui.T("没有发现部署目标。你仍可导出技能包。","No agents found. You can still export the skill."),0,94,PageWidth,46,14,Ink.Muted,false);
            }
            finally { targets.ResumeLayout(true); }
            if (receipts.Length == 0)
                foreach (var item in agents.Where(Hub.Eligible)) boxes[Hub.Field(item,"id")].Checked = true;
            int count = agents.Count(t => Hub.Flag(t,"detected"));
            summary.Text = Ui.Format("已检测到 {0}，其中 {1} 个可安装或更新。",
                "Found {0} · {1} ready for installation or update",Ui.Agents(count),agents.Count(Hub.Eligible));
            guidance.Text = managed ? Ui.T("部署会在共享技能库登记本机，兼容的 Agent 可共同发现。","This PC will be added to the shared skill registry. Other compatible agents can discover the skill.") :
                Ui.T("兼容的 Agent 可共同发现共享技能。\n部署时保留已有修改，不重启客户端。","Compatible agents can discover shared skills. Installation preserves local edits and leaves agents running.");
            UpdateSelection();
        }

        string[] Selected()
        {
            if (!scanned) return new string[0];
            return agents.Where(Hub.Eligible).Select(t => Hub.Field(t,"id")).Where(id => boxes[id].Checked).ToArray();
        }

        void UpdateSelection()
        {
            string[] selected = Selected();
            int count = selected.Length;
            int updates = agents.Count(t => Hub.Flag(t,"update") && selected.Contains(Hub.Field(t,"id")));
            string verb = updates == 0 ? Ui.T("安装所选","Install") : updates == count ? Ui.T("更新所选","Update") : Ui.T("安装或更新","Install or update");
            install.Text = verb + (count == 0 ? "" : " (" + count + ")");
            install.AccessibleName = install.Text;
            install.Enabled = !busy && count > 0;
            if (page == 0 && !busy)
                SetNote(count > 0 ? Ui.Format("已选 {0}。将部署 Skill 和命令行工具。",
                    "{0} selected for skill and CLI installation.",Ui.Agents(count)) :
                    !scanned ? Ui.T("扫描本机后，选择要部署的 Agent。","Scan this PC and choose your agents.") :
                    agents.Any(Hub.Eligible) ? Ui.T("勾选目标后，一键部署 Skill 和命令行工具。","Choose agents to install the skill and CLI.") :
                    Ui.T("没有可部署的目标。可重新扫描或导出技能包。","No agents ready. Scan again or export the skill."), Ink.Muted);
        }

        async Task Scan(Json[] results)
        {
            scanned = false;
            targets.Enabled = false;
            summary.Text = Ui.T("正在检测本机上的 Agent…","Looking for agents on this PC…");
            try
            {
                DisplayTargets(await Hub.Call("agents scan", null, true), results);
                targets.Enabled = true;
            }
            finally
            {
                if (!scanned) summary.Text = Ui.T("未完成扫描。可重新扫描或导出技能包。","Scan incomplete. Scan again or export the skill.");
            }
        }

        Task RefreshScan()
        {
            return Guard(Ui.T("正在检测本机上的 Agent…","Looking for agents on this PC…"), async delegate {
                await Scan(new Json[0]);
                SetNote(agents.Any(Hub.Eligible) ? Ui.T("已选中可用目标，点击安装即可部署。","Compatible agents are selected. Review and install.") :
                    Ui.T("没有可部署的目标。可重新扫描或导出技能包。","No agents ready. Scan again or export the skill."),Ink.Muted);
            });
        }

        string DeploymentInput()
        {
            var ids = Selected();
            if (ids.Length == 0) throw new Hub.Failure(Ui.T("请选择检测到的可安装或更新目标。","Select an agent to install or update."));
            return new JavaScriptSerializer().Serialize(new Json {{"targets",ids}});
        }

        async void Deploy(object o, EventArgs e)
        {
            await Guard(Ui.T("正在部署所选 Agent 的 Skill 和命令行工具…","Installing the skill and CLI for selected agents…"), async delegate {
                var ids = Selected();
                string input = DeploymentInput();
                scanned = false;
                targets.Enabled = false;
                Json reply = await Hub.Call("agents deploy --stdin",input,true);
                Json[] results = Hub.Rows(reply,"results");
                bool confirmed = results.Length == ids.Length && results.All(r =>
                    ids.Contains(Hub.Field(r,"id")) && r.ContainsKey("success") && r["success"] is bool);
                await Scan(confirmed ? results : new Json[0]);
                if (!confirmed) throw new Hub.Failure(Ui.T("部署回执不完整。请核对上方的最新扫描结果。","Incomplete response. Review the latest scan above."));
                int ok = results.Count(r => Hub.Flag(r,"success"));
                SetNote(ok == ids.Length ? Ui.Format("已部署到 {0}。请在新会话中使用。",
                    "Installed for {0}. Start a new session to use it.",Ui.Agents(ok)) :
                    Ui.Format("成功 {0} 个，未完成 {1} 个。请查看列表中的原因。",
                        "{0} complete, {1} incomplete. See the list for details.",ok,ids.Length-ok),
                    ok == ids.Length ? Ink.Good : Ink.Error);
            });
        }

        void Switch(int index)
        {
            if (busy) return;
            if (page == 1 && index != 1) { secret.Box.Clear(); secret.Box.ClearUndo(); }
            page = index;
            for (int i=0; i<tabs.Length; i++) {
                pages[i].Visible = i == index;
                tabs[i].SelectedNav = i == index;
                tabs[i].Invalidate();
            }
            install.Visible = index == 0;
            notice.Width = S(index == 0 ? 324 : PageWidth);
            if (index == 0) UpdateSelection();
            else if (index == 1) SetNote(Ui.T("本机凭据由 Windows 管理，窗口不会显示已保存的密钥。","Windows manages local credentials. This app never displays saved keys."), Ink.Muted);
            else
            {
                SetNote(Ui.T("时间均为本机时间。额度仅在首次查看和手动刷新时查询。","All times are local. Usage loads on first view and when you refresh."), Ink.Muted);
#if !OFFLINE
                if (!quotaRead) ReadQuota();
#endif
            }
        }

        void SetNote(string message, Color color)
        {
            notice.Text = message;
            notice.ForeColor = color;
        }

        void BuildQuota(Panel p)
        {
            Copy(p,Ui.T("额度与用量","Usage"),0,0,260,38,23,Ink.Body,true);
            ButtonFor(p,Ui.T("刷新额度","Refresh"),375,1,107,35,false,delegate { ReadQuota(); });
            stamp = Copy(p,Ui.T("首次查看时查询","Usage loads on first view"),0,39,PageWidth,26,12,Ink.Muted,false);
            var card = Place(p,new Panel { BackColor=Ink.Fog },0,77,PageWidth,83);
            Copy(card,Ui.T("ChatGPT 套餐","ChatGPT plan"),13,9,121,22,12,Ink.Muted,false);
            remainingTitle = Copy(card,Ui.T("生图剩余","Images left"),145,9,132,22,12,Ink.Muted,false);
            resetTitle = Copy(card,Ui.T("生图重置时间","Image quota resets"),292,9,181,22,12,Ink.Muted,false);
            plan = Copy(card,Absent,13,33,121,35,15,Ink.Body,true);
            imageRemaining = Copy(card,Absent,145,33,142,35,16,Ink.Body,true);
            imageReset = Copy(card,Absent,292,33,181,35,15,Ink.Body,true);
            for (int i=0;i<2;i++)
            {
                int y = 170 + 37*i;
                windows[i] = Copy(p,"",0,y,210,30,13,Ink.Body,true);
                percents[i] = RightLabel(p,"",205,y,90,30,14,Ink.Accent,true);
                resets[i] = RightLabel(p,"",295,y,187,30,12,Ink.Muted,false);
            }
            track = Place(p,new Panel {BackColor=Ink.Fog, Visible=false},3,216,476,7);
            bar = Place(track,new Panel {BackColor=Ink.Accent},0,0,0,7);
            usageHint = Copy(p,"",0,248,PageWidth,42,12,Ink.Muted,false);
            Rule(p,297);
            Copy(p,Ui.T("本机成功生图","Images created on this PC"),0,312,PageWidth,28,15,Ink.Body,true);
            string[] fields = {Ui.T("今日","Today"),Ui.T("累计","All time"),Ui.T("通过订阅","Subscription"),Ui.T("通过 API","API")};
            for (int i=0;i<4;i++)
            {
                int x = i*122;
                Copy(p,fields[i],x,348,115,23,12,Ink.Muted,false);
                totals[i] = Copy(p,Absent,x,370,115,39,15,Ink.Body,true);
            }
            Copy(p,Ui.T("仅统计这台电脑上通过 GPT-Image Hub 成功生图的次数。","Counts only successful image requests through GPT-Image Hub on this PC."),0,416,PageWidth,33,12,Ink.Muted,false);
        }

        static string Absent { get { return Ui.T("未提供","Not reported"); } }

        static decimal? Measure(Json obj, string key)
        {
            decimal n;
            if (!Decimal.TryParse(Hub.Field(obj,key),NumberStyles.Float,CultureInfo.InvariantCulture,out n) || n < 0)
                return null;
            return n;
        }

        static string Percent(Json obj)
        {
            decimal? value = Measure(obj,"remainingPercent");
            return value.HasValue && value <= 100 ? value.Value.ToString("0.##",CultureInfo.InvariantCulture)+"%" : Absent;
        }

        static string Reset(Json obj, bool shortDate = false)
        {
            long seconds;
            if (!Int64.TryParse(Hub.Field(obj,"resetsAt"),out seconds) || seconds <= 0 || seconds > 253402300799L)
                return Absent;
            return Ui.Time(DateTimeOffset.FromUnixTimeSeconds(seconds).LocalDateTime,shortDate);
        }

        static string Duration(int minutes)
        {
            if (minutes <= 0) return "";
            if (minutes % 1440 == 0) return Ui.Format("{0} 天",minutes == 1440 ? "{0} day" : "{0} days",minutes/1440);
            if (minutes % 60 == 0) return Ui.Format("{0} 小时",minutes == 60 ? "{0} hour" : "{0} hours",minutes/60);
            return Ui.Format("{0} 分钟","{0} min",minutes);
        }

        void DisplayQuota(Json data)
        {
            string tier = Hub.Field(data,"plan").Trim();
            bool pro = tier.Equals("pro",StringComparison.OrdinalIgnoreCase);
            plan.Text = tier == "" ? Absent : CultureInfo.InvariantCulture.TextInfo.ToTitleCase(tier.ToLowerInvariant());
            plan.Font = Face(plan.Text.Length > 9 ? 15 : 18,true);
            Json image = Hub.Object(data,"image");
            bool provided = Hub.Flag(image,"available");
            decimal? left = Measure(image,"remaining"), limit = Measure(image,"limit");
            remainingTitle.Text = Ui.T("生图剩余","Images left");
            resetTitle.Text = Ui.T("生图重置时间","Image quota resets");
            imageRemaining.Text = !provided ? Absent : left.HasValue ?
                left.Value.ToString("0",Ui.Locale) + (limit.HasValue ? " / "+limit.Value.ToString("0",Ui.Locale) : "") :
                Percent(image);
            imageReset.Text = provided ? Reset(image) : Absent;

            Json codex = Hub.Object(data,"codex");
            var active = new [] {Hub.Object(codex,"primary"),Hub.Object(codex,"secondary")}.Where(o =>
                Hub.Flag(data,"rateLimitsAvailable") && o.Count > 0).ToArray();
            bool weekly = false;
            for (int i=0;i<windows.Length;i++)
            {
                bool present = i < active.Length;
                var period = present ? active[i] : new Json();
                int minutes;
                Int32.TryParse(Hub.Field(period,"windowDurationMins"),out minutes);
                bool shared = pro && minutes == 10080;
                if (shared && !provided)
                {
                    remainingTitle.Text = Ui.T("共享剩余","Shared quota left");
                    imageRemaining.Text = Percent(period);
                    resetTitle.Text = Ui.T("下次重置","Next reset");
                    imageReset.Text = Reset(period,true);
                }
                weekly |= shared;
                string label = shared ? Ui.T("ChatGPT 与 Codex 共享周额度","ChatGPT + Codex weekly quota") :
                    Ui.T("账户用量窗口","Usage window") + (minutes > 0 ? " · "+Duration(minutes) : "");
                windows[i].Text = present || i==0 ? label : "";
                string percent = Percent(period);
                percents[i].Text = present ? (percent == Absent ? Absent : Ui.Format("剩余 {0}","{0} left",percent)) : i == 0 ? Absent : "";
                percents[i].Font = Face(percents[i].Text == Absent ? 12 : 14,true);
                percents[i].ForeColor = percents[i].Text == Absent ? Ink.Muted : Ink.Accent;
                string reset = Reset(period);
                resets[i].Text = present ? reset == Absent ? Ui.T("重置时间未提供","Reset time not reported") : Ui.Format("{0} 重置","Resets {0}",reset) : "";
                if (shared && !provided && active.Length == 1)
                {
                    percents[i].Text = "";
                    resets[i].Text = Ui.T("每 7 天重置","Resets every 7 days");
                }
            }
            decimal? amount = active.Length == 1 ? Measure(active[0],"remainingPercent") : null;
            track.Visible = amount.HasValue && amount <= 100;
            bar.Width = amount.HasValue && amount <= 100 ? (int)Math.Round(track.Width * amount.Value / 100) : 0;
            usageHint.Text = weekly ? Ui.T("共享周额度包括生图等任务，无法换算成张数。","This weekly quota covers images and other tasks. Image counts vary.") :
                active.Length == 0 ? Ui.T("暂时没有可用的账户用量窗口。","No account usage window is available.") : Ui.T("账户用量窗口按上游返回的时长展示，无法换算成生图张数。","Account usage windows cannot be converted into image counts.");
            if (!provided) usageHint.Text += Ui.T("\n上游未提供独立的生图张数和重置时间。","\nNo separate image count or reset time was reported.");
            Json local = Hub.Object(data,"local");
            string[] names = {"today","total","subscription","api"};
            for (int i=0;i<totals.Length;i++)
            {
                decimal? value = Measure(local,names[i]);
                totals[i].Text = Hub.Flag(local,"available") && value.HasValue ? value.Value.ToString("#,0",Ui.Locale) : Absent;
                totals[i].Font = Face(totals[i].Text==Absent ? 15 : 22,true);
                totals[i].ForeColor = totals[i].Text==Absent ? Ink.Muted : Ink.Body;
            }
        }

        async void ReadQuota()
        {
            if (busy) return;
            quotaRead = true;
            await Guard(Ui.T("正在查询账号额度和本机记录…","Checking account limits and local usage…"),async delegate {
                DateTime now = DateTime.Now;
                stamp.Text = Ui.T("正在读取…","Loading…");
                bool success = false;
                try
                {
                    DisplayQuota(await Hub.Call("quota",null,true));
                    success = true;
                    stamp.Text = Ui.Stamp(now);
                    SetNote(Ui.T("仅在首次查看和点击刷新时查询额度。","Usage loads on first view and when you refresh."),Ink.Muted);
                }
                finally
                {
                    if (!success) { DisplayQuota(new Json()); stamp.Text = Ui.T("查询失败，请手动刷新。","Could not load usage. Refresh to try again."); }
                }
            });
        }

        bool Ask(string title, string body)
        {
#if OFFLINE
            throw new InvalidOperationException("No dialogs in preview mode");
#else
            return MessageBox.Show(this, body, title, MessageBoxButtons.OKCancel,
                MessageBoxIcon.Information, MessageBoxDefaultButton.Button2) == DialogResult.OK;
#endif
        }

        async Task Guard(string progress, Func<Task> run)
        {
            if (busy) return;
            busy = true;
            pages[page].Enabled = side.Enabled = install.Enabled = false;
            SetNote(progress, Ink.Muted);
            try { await run(); }
            catch (Hub.Failure err) { SetNote(err.Message,Ink.Error); }
            catch (Exception) { SetNote(Ui.T("操作结果未知，请检查 CLI 后重新扫描或刷新。","Result unconfirmed. Check the CLI, then scan or refresh."),Ink.Error); }
            finally
            {
                busy = false;
                pages[page].Enabled = side.Enabled = true;
                install.Enabled = Selected().Length > 0;
            }
        }

        void DisplayStatus(Json data)
        {
            bool subError = Hub.Flag(data,"statusError");
            bool hasKey = Hub.Flag(data,"apiKey");
            var codex = Hub.Flag(data,"codexInstalled") ||
                agents.Any(t => Hub.Field(t,"id") == "codex" && Hub.Flag(t,"detected"));
            signedIn = Hub.Flag(data,"subscription");
            storedKey = Hub.Flag(data,"storedKey");
            fromEnv = Hub.Field(data,"keySource") == "environment";
            subInfo.Text = !statusKnown || subError ? Ui.T("状态未知","Unknown") : signedIn ? Ui.T("已登录","Signed in") : Ui.T("未连接","Not connected");
            apiInfo.Text = !statusKnown ? Ui.T("状态未知","Unknown") : fromEnv ? hasKey ? Ui.T("环境密钥","Environment key") : Ui.T("密钥不可用","Key unavailable") : hasKey ? Ui.T("已配置","Configured") : Ui.T("未配置","Not configured");
            subInfo.ForeColor = signedIn ? Color.FromArgb(130,232,202) : Ink.Pale;
            apiInfo.ForeColor = hasKey ? Color.FromArgb(130,232,202) : Ink.Pale;
            login.Enabled = statusKnown && codex && !signedIn && !subError;
            login.Text = signedIn ? Ui.T("已登录","Signed in") : Ui.T("登录 ChatGPT","Sign in");
            accountHint.Text = !statusKnown ? Ui.T("暂时无法读取连接状态。","Connection status unavailable.") : signedIn ?
                Ui.T("已通过 Codex 连接 ChatGPT。\n可在额度与用量页查看套餐信息。","Connected to ChatGPT via Codex.\nOpen Usage to check your plan.") :
                !codex ? Ui.T("未检测到 Codex，请安装官方客户端后刷新。","Codex not detected. Install the official app and refresh.") :
                subError ? Ui.T("未能确认 Codex 登录状态，请检查客户端后刷新。","Could not verify sign-in. Check Codex and refresh.") :
                Ui.T("使用官方 Codex 设备码登录。\n请在浏览器中完成授权。","Sign in using the official Codex device code.\nFinish authorization in your browser.");
            keyButton.Enabled = secret.Enabled = statusKnown && !fromEnv;
            keyButton.Text = storedKey ? Ui.T("替换密钥","Replace key") : Ui.T("保存密钥","Save key");
            storageInfo.Text = !statusKnown ? Ui.T("请先检查 CLI 状态。","Check the companion CLI first.") : fromEnv ?
                Ui.T("当前使用 GPT_IMAGE_HUB_API_KEY 环境变量。\n启用期间无法替换本机保存的密钥。","GPT_IMAGE_HUB_API_KEY is active.\nDisable this override before replacing a saved key.") :
                storedKey ? Ui.T("已保存项目密钥。只有替换时才需要输入新密钥。","Project key saved. Enter a new key only to replace it.") : Ui.T("请输入 OpenAI 项目密钥。API 按实际用量单独计费。","Enter an OpenAI project key. API usage is billed separately.");
        }

        async Task ReadStatus()
        {
            if (readingStatus) return;
            readingStatus = true;
            login.Enabled = keyButton.Enabled = secret.Enabled = false;
            Json data = new Json();
            bool previous = signedIn;
            statusKnown = false;
            try {
                data = await Hub.Call("status",null,true);
                string source = Hub.Field(data,"keySource");
                statusKnown = new [] { "subscription","apiKey","skill","engine","storedKey","statusError" }
                    .All(field => data.ContainsKey(field) && data[field] is bool) &&
                    (source == "credential" || source == "environment" || source == "none");
                if (!statusKnown) throw new Hub.Failure(Ui.T("此 CLI 版本未提供完整的状态信息。","This CLI version returned incomplete status information."));
            }
            finally
            {
                readingStatus = false;
                if (!IsDisposed)
                {
                    DisplayStatus(data);
                    if (previous != signedIn && page != 2) quotaRead = false;
                }
            }
        }

        async Task RefreshStatus()
        {
            if (readingStatus) return;
            if (page == 1) SetNote(Ui.T("正在检查本机登录和凭据状态…","Checking sign-in and local credentials…"),Ink.Muted);
            try {
                await ReadStatus();
                if (!IsDisposed && page == 1) SetNote(Ui.T("已更新本机状态。","Local status refreshed."),Ink.Good);
            }
            catch (Exception) {
                if (!IsDisposed && page == 1) SetNote(Ui.T("暂时无法读取账号信息，请检查配套 CLI。","Account details unavailable. Check the companion CLI."), Ink.Error);
            }
        }

        async void Login(object o, EventArgs e)
        {
            await Guard(Ui.T("请在 Codex 官方窗口和浏览器中完成登录。","Finish signing in through Codex and your browser."), async delegate {
                if (!Hub.Installed) throw new Hub.Failure(Ui.T("未找到配套的 CLI。","Companion CLI not found."));
#if !OFFLINE
                using (var child = Process.Start(new ProcessStartInfo(Hub.Exe, "login") {
                    UseShellExecute=true, WorkingDirectory=AppDomain.CurrentDomain.BaseDirectory,
                    WindowStyle=ProcessWindowStyle.Normal }))
                {
                    await Task.Run(() => child.WaitForExit());
                    if (child.ExitCode != 0) throw new Hub.Failure(Ui.T("尚未完成登录，请检查官方 Codex 客户端。","Sign-in incomplete. Check the official Codex app."));
                }
#endif
                await ReadStatus();
                SetNote(signedIn ? Ui.T("已连接 ChatGPT。","Connected to ChatGPT.") : Ui.T("尚未检测到 ChatGPT 登录。","No ChatGPT sign-in detected."), signedIn ? Ink.Good : Ink.Error);
            });
        }

        async void SaveKey(object o, EventArgs e)
        {
            string value = secret.Box.Text.Trim();
            secret.Box.Clear();
            secret.Box.ClearUndo();
            if (value.Length == 0 || fromEnv || !statusKnown) { SetNote(Ui.T("请输入项目密钥。","Enter your project key."), Ink.Error); return; }
            bool replace = storedKey;
            if (replace && !Ask(Ui.T("替换本机密钥","Replace saved key"), Ui.T("确认替换 GPT-Image Hub 已保存的 OpenAI 项目密钥？其他应用的账号设置保持不变。","Replace the OpenAI project key saved for GPT-Image Hub on this PC? Other apps keep their own account settings."))) return;
            await Guard(Ui.T("正在写入本机凭据管理器…","Saving the key in Windows Credential Manager…"), async delegate {
                try { await Hub.Call(replace ? "key set --stdin --replace" : "key set --stdin", value, false); }
                finally { value = null; }
                await ReadStatus();
                SetNote(storedKey ? Ui.T("本机密钥已保存，未验证 API 权限。","Key saved. API permissions have not been tested.") : Ui.T("未能确认本机密钥状态，请刷新。","Could not verify the saved key. Refresh status."), storedKey ? Ink.Good : Ink.Error);
            });
        }

        async void Export(object o, EventArgs e)
        {
            using (var dlg = new FolderBrowserDialog { Description = Ui.T("选择导出目录，将创建技能文件夹和 ZIP，含本机 CLI，不含账号和密钥。","Choose a folder for the skill and ZIP. Both include the local CLI and exclude accounts and keys.") })
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                string folder = dlg.SelectedPath;
                if (!Hub.IsLocal(folder)) { SetNote(Ui.T("请选择本机导出目录。","Choose a local folder for the export."), Ink.Error); return; }
                await Guard(Ui.T("正在导出技能包…","Exporting the skill…"), async delegate {
                    await Hub.Call("skill export --dir " + Hub.QuoteDirectory(folder), null, false);
                    try
                    {
                        await Task.Run(() => Hub.Archive(folder));
                        SetNote(Ui.T("已导出文件夹和 gpt-image-hub.zip，不含账号。","Folder and gpt-image-hub.zip exported without credentials."), Ink.Good);
                    }
                    catch (IOException) { SetNote(Ui.T("文件夹已导出。ZIP 同名或不可写，未覆盖。","Folder exported. The ZIP already exists or could not be written."),Ink.Error); }
                });
            }
        }

#if OFFLINE
        protected override bool ShowWithoutActivation { get { return true; } }

        static Json SampleAgent(string id, string name, bool found, bool installed, bool update)
        {
            return new Json {
                {"id",id},{"name",name},{"detected",found},{"installed",installed},
                {"update",update},{"canInstall",found && (!installed || update)},
                {"reason",found ? "" : "未检测到客户端"},
                {"path",id == "claude" ? @"~\.claude\skills\gpt-image-hub" : @"~\.agents\skills\gpt-image-hub"}
            };
        }

        internal void RunChecks(string dir)
        {
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            Location = new Point(-32000, -32000);
            Opacity = 0;
            Show();
            if (!Hub.IsLocal(Environment.SystemDirectory) || Hub.IsLocal(@"\\example\share") || Hub.IsLocal("folder"))
                throw new Exception("Path detection");
            if (Hub.QuoteDirectory("D:\\") != "\"D:\\\\\"") throw new Exception("Export quoting");
            statusKnown = true;
            var status = new Json {
                {"subscription",true},{"statusError",false},{"engine",true},{"apiKey",false},
                {"codexInstalled",true},{"storedKey",false},{"keySource","none"},{"skill",false}
            };
            DisplayStatus(status);
            var list = new [] {
                SampleAgent("codex","Codex",true,false,false),
                SampleAgent("opencode","OpenCode",true,false,false),
                SampleAgent("cursor","Cursor",true,false,false),
                SampleAgent("grok","Grok Build",true,false,false),
                SampleAgent("workbuddy","WorkBuddy",true,false,false),
                SampleAgent("doubao","豆包工作",true,false,false),
                SampleAgent("claude","Claude Code",true,true,false),
                SampleAgent("qwen","Qwen Code",false,false,false)
            };
            foreach (var item in list.Skip(4).Take(2))
            {
                item["canInstall"] = false;
                item["reason"] = "需导出后按客户端要求导入";
                item["path"] = "";
            }
            list[4]["reasonCode"] = "import";
            list[4]["reason"] = "unused legacy text";
            var json = new JavaScriptSerializer();
            var data = json.Deserialize<Json>(json.Serialize(new Json {{"targets",list},{"managed",true}}));
            DisplayTargets(data,new Json[0]);
            if (!install.Enabled || Selected().Length != 4 || boxes["claude"].Enabled || boxes["qwen"].Enabled || boxes["workbuddy"].Enabled || boxes["doubao"].Enabled)
                throw new Exception("Availability guard");
            if (Ui.ReasonCode(list[4]) != "import" || Ui.ReasonCode(list[5]) != "import")
                throw new Exception("Legacy and code-based manual imports");
            Snap(dir,"agents");
            boxes["cursor"].Checked = boxes["grok"].Checked = false;
            if (DeploymentInput() != "{\"targets\":[\"codex\",\"opencode\"]}") throw new Exception("Deployment payload");
            list[0]["installed"] = list[0]["update"] = true;
            DisplayTargets(new Json {{"targets",list},{"managed",false}},new Json[0]);
            Snap(dir,"update");
            boxes["opencode"].Checked = boxes["cursor"].Checked = boxes["grok"].Checked = false;
            if (!install.Text.StartsWith(Ui.T("更新所选","Update"))) throw new Exception("Update action");
            var receipts = new [] {
                new Json {{"id","codex"},{"success",true},{"reason",""}},
                new Json {{"id","opencode"},{"success",false},{"reasonCode","protected"},{"reason","ignored"}}
            };
            list[0]["canInstall"] = list[0]["update"] = false;
            list[1]["canInstall"] = false;
            DisplayTargets(new Json {{"targets",list},{"managed",false}},receipts);
            if (install.Enabled || boxes["opencode"].Enabled || boxes["codex"].Enabled)
                throw new Exception("Scan did not clear invalid selections");
            SetNote(Ui.T("成功 1 个，未完成 1 个。请查看列表中的原因。","1 complete, 1 incomplete. See the list for details."),Ink.Error);
            Snap(dir,"results");
            DisplayTargets(new Json {{"targets",new Json[0]},{"managed",false}},new Json[0]);
            if (install.Enabled || Selected().Length > 0) throw new Exception("Empty list");
            Snap(dir,"empty");

            Switch(1);
            Snap(dir,"account");
            status["keySource"] = "environment";
            DisplayStatus(status);
            if (keyButton.Enabled || secret.Enabled) throw new Exception("Environment key guard");
            Snap(dir,"override");
            status["subscription"] = false;
            status["keySource"] = "credential";
            status["storedKey"] = status["apiKey"] = true;
            DisplayStatus(status);
            Snap(dir,"login");
            if (!login.Enabled || keyButton.Text != Ui.T("替换密钥","Replace key")) throw new Exception("Account status");
            status["codexInstalled"] = false;
            DisplayStatus(status);
            if (login.Enabled) throw new Exception("Login availability");
            Snap(dir,"missing");
            secret.Box.Text="fixture";
            Switch(2);
            if (quotaRead) throw new Exception("Unexpected network lookup during preview");
            if (secret.Box.CanUndo || secret.Box.TextLength>0) throw new Exception("Key retained");
            stamp.Text = Ui.Stamp(new DateTime(2026,12,26,10,30,0));
            status["subscription"] = status["codexInstalled"] = true;
            DisplayStatus(status);
            Json period = new Json {{"remainingPercent",89},{"windowDurationMins",10080},{"resetsAt",1798761600}};
            var quota = new Json {
                {"plan","pro"},{"image",new Json {{"available",false}}},
                {"rateLimitsAvailable",true},{"codex",new Json {{"secondary",period}}},
                {"local",new Json {{"available",true},{"today",0},{"total",214},{"subscription",202},{"api",12}}}
            };
            DisplayQuota(json.Deserialize<Json>(json.Serialize(quota)));
            if (!track.Visible || bar.Width != (int)Math.Round(track.Width*.89m) || plan.Text != "Pro" || imageRemaining.Text != "89%" || imageReset.Text == Absent ||
                !windows[0].Text.Contains(Ui.T("共享周额度","weekly quota")) || remainingTitle.Text != Ui.T("共享剩余","Shared quota left") || resetTitle.Text != Ui.T("下次重置","Next reset") || totals[0].Text != "0")
                throw new Exception("Shared quota labels");
            Snap(dir,"quota");
            quota["plan"]="plus";
            quota["codex"] = new Json {{"primary",new Json {{"remainingPercent",0},{"windowDurationMins",300}}},{"secondary",period}};
            quota["image"] = new Json {{"available",true},{"remaining",5},{"limit",10},{"resetsAt",1798761600}};
            DisplayQuota(quota);
            if (remainingTitle.Text != Ui.T("生图剩余","Images left") || windows[1].Text.Contains(Ui.T("共享","weekly")) || !windows[0].Text.Contains(Ui.T("5 小时","5 hours")) ||
                !windows[1].Text.Contains(Ui.T("7 天","7 days")) || percents[0].Text != Ui.T("剩余 0%","0% left") ||
                imageRemaining.Text != "5 / 10" || imageReset.Text == Absent) throw new Exception("Separate quotas");
            Snap(dir,"limits");
            DisplayQuota(new Json());
            if (track.Visible || imageRemaining.Text != Absent || totals[1].Text != Absent || plan.Text != Absent ||
                percents[1].Text != "") throw new Exception("No stale quota");
            Snap(dir,"unavailable");
        }

        static void CheckLabels(Control root)
        {
            if (!Ui.Chinese)
            {
                string visible = String.Concat(root.Text, root.AccessibleName);
                if (visible.Any(c => c >= '\u3400' && c <= '\u9fff'))
                    throw new Exception("Chinese text in English view: " + root.Name);
            }
            if (root.Visible && root is Label && root.Text.Length > 0)
            {
                var preferred = root.GetPreferredSize(new Size(root.Width,0));
                if (preferred.Height > root.Height || preferred.Width > root.Width)
                    Console.Error.WriteLine("Check label layout: " + root.Text);
            }
            foreach (Control c in root.Controls) CheckLabels(c);
        }

        static void CreateHandles(Control root)
        {
            var handle=root.Handle;
            foreach (Control control in root.Controls) CreateHandles(control);
        }

        void Snap(string dir, string name)
        {
            CreateHandles(this);
            Application.DoEvents();
            CheckLabels(this);
            // Render the client without showing the window or activating a user session.
            using (var bitmap = new Bitmap(Width,Height))
            {
                DrawToBitmap(bitmap, new Rectangle(Point.Empty,Size));
                var delta = PointToScreen(Point.Empty);
                using (var client=bitmap.Clone(new Rectangle(delta.X-Left,delta.Y-Top,ClientSize.Width,ClientSize.Height),
                    System.Drawing.Imaging.PixelFormat.Format32bppArgb))
                    client.Save(Path.Combine(dir, name+".png"),System.Drawing.Imaging.ImageFormat.Png);
            }
        }
#endif
    }

#if OFFLINE
    static class Preview
    {
        const string Fixture = "𠮷 中文\nAgent 部署";
        internal static int PipeTest()
        {
            using (var bytes = new MemoryStream())
            {
                Console.OpenStandardInput().CopyTo(bytes);
                // The .NET Framework process writer may emit its own preamble
                // before BaseStream is exposed on UTF-8 Windows hosts.
                byte[] raw = bytes.ToArray();
                int offset = raw.Take(3).SequenceEqual(Encoding.UTF8.GetPreamble()) ? 3 : 0;
                if (!raw.Skip(offset).SequenceEqual(new UTF8Encoding(false).GetBytes(Fixture))) return 1;
            }
            // Setting Console.OutputEncoding changes the code page and can fail
            // when stdout is only a redirected pipe. Match the raw Rust output.
            byte[] result = new UTF8Encoding(false).GetBytes("{\"marker\":\"通过\"}\n");
            using (Stream output = Console.OpenStandardOutput()) output.Write(result,0,result.Length);
            return 0;
        }

        internal static int Run(string path)
        {
            Json result = Hub.Call("--pipe-test", Fixture, true).GetAwaiter().GetResult();
            if (Hub.Field(result,"marker") != "通过") throw new Exception("UTF-8 pipe verification");
            // Locale choice follows Windows display language, independent of regional date settings.
            foreach (var locale in new [] {"zh-CN","zh-TW","en-US","fr-FR"})
            {
                System.Threading.Thread.CurrentThread.CurrentUICulture = CultureInfo.GetCultureInfo(locale);
                bool zh = locale.StartsWith("zh",StringComparison.Ordinal);
                if (Ui.Chinese != zh || Ui.Locale.Name != (zh ? "zh-CN" : "en-US") ||
                    Ui.Name(new Json {{"id","trae-cn"}}) != (zh ? "TRAE 国内版" : "TRAE China") ||
                    Ui.Name(new Json {{"id","doubao"}}) != (zh ? "豆包工作" : "Doubao Work") ||
                    Ui.Time(new DateTime(2026,12,31,16,20,0),true) != (zh ? "12月31日 16:20" : "Dec 31, 16:20"))
                    throw new Exception("Locale selection or local time format");
                foreach (var reason in Ui.Reasons)
                {
                    string expected = reason.Value[zh ? 0 : 1];
                    if (Ui.Reason(new Json {{"reasonCode",reason.Key},{"reason","ignored"}}) != expected ||
                        Ui.Reason(new Json {{"reason",reason.Value[0]}}) != expected)
                        throw new Exception("Reason translation: " + reason.Key);
                }
            }
            foreach (var locale in new [] {"en-US","zh-CN"})
            foreach (var dpi in new [] {100,150})
            {
                System.Threading.Thread.CurrentThread.CurrentUICulture = CultureInfo.GetCultureInfo(locale);
                string dir=Path.Combine(path,locale,dpi.ToString(CultureInfo.InvariantCulture));
                Directory.CreateDirectory(dir);
                using (var form=new HubForm(dpi/100f))
                {
                    form.RunChecks(dir);
                    if (dpi == 100 && locale == "en-US")
                    {
                        using (var stream = File.Create(Path.Combine(path, "hub.ico"))) form.Icon.Save(stream);
                    }
                }
            }
            return 0;
        }
    }
#endif
}
