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
            SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
#if OFFLINE
            if (args.Length != 1) return 2;
            if (args[0] == "--pipe-test") return Preview.PipeTest();
            try { return Preview.Run(args[0]); }
            catch (Exception ex) { Console.Error.WriteLine(ex.GetType().Name + " " + ex.Message); return 1; }
#else
            Application.Run(new HubForm());
            return 0;
#endif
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
                throw new Failure("没有收到完整的清单，请检查配套 CLI。");
            var rows = ((System.Collections.IList)value).Cast<object>().ToArray();
            if (rows.Any(row => !(row is Json) || String.IsNullOrWhiteSpace(Field((Json)row,"id"))) ||
                rows.Select(row => Field((Json)row,"id")).Distinct().Count() != rows.Length)
                throw new Failure("检测到无效或重复的目标，未能核实状态。请重新扫描。");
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
                return new Failure("保存失败，请检查密钥和凭据管理器。");
            if (command.StartsWith("skill ", StringComparison.Ordinal))
                return new Failure("导出失败，请检查目录权限和同名文件。");
            if (command == "agents scan") return new Failure("扫描失败，请重新扫描或导出技能包。");
            if (command == "agents deploy --stdin") return new Failure("部署结果未知，请重新扫描，确认当前安装状态。");
            if (command == "quota") return new Failure("暂时无法读取额度。请检查登录状态后手动刷新。");
            return new Failure("无法读取账号状态，请检查配套 CLI。");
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
                if (!Installed) throw new Failure("未找到配套 CLI。请将 gpt-image-hub.exe 放在同一目录。");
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
                    if (child.ExitCode != 0) throw Classify(command);
                    if (!requireJson) return new Json();
                    Json result = new JavaScriptSerializer { MaxJsonLength = 65536 }.Deserialize<Json>(stdout.Result);
                    if (result == null) throw new Failure("没有收到有效回执，操作结果尚未确认。");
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
                fonts[key] = new Font("Microsoft YaHei UI", size * scale, bold ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Pixel);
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
            string[] nav = { "Agent 部署", "账号连接", "额度与用量" };
            for (int i=0; i<3; i++)
            {
                int n = i;
                tabs[i] = ButtonFor(side, nav[i], 11, 98+i*49, 132, 41, false, delegate { Switch(n); });
                tabs[i].NavIcon = i;
                pages[i] = Place(this, new Panel { BackColor = Color.White, Visible = false }, 178, 18, PageWidth, 455);
            }
            Place(side, new Panel { BackColor = Color.FromArgb(56, 72, 100) }, 18, 417, 118, 1);
            Copy(side, "ChatGPT", 16, 434, 116, 22, 13, Color.White, true);
            subInfo = Copy(side, "正在检查", 16, 455, 126, 20, 12, Ink.Pale, false);
            Copy(side, "OpenAI API", 16, 488, 116, 22, 13, Color.White, true);
            apiInfo = Copy(side, "正在检查", 16, 509, 126, 20, 12, Ink.Pale, false);
            BuildAgents(pages[0]);
            BuildAccounts(pages[1]);
            BuildQuota(pages[2]);
            Place(this, new Panel { BackColor = Ink.Line }, 178, 478, PageWidth, 1);
            notice = Copy(this, "", 178, 489, PageWidth, 54, 12, Ink.Muted, false);
            install = ButtonFor(this, "安装所选", 512, 496, 148, 41, true, Deploy);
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
            Copy(p, "账号连接", 0, 0, PageWidth, 38, 23, Ink.Body, true);
            Copy(p, "可同时连接 ChatGPT 订阅和 OpenAI API，两者分别计费。", 0, 42, PageWidth, 28, 13, Ink.Muted, false);
            Caption(p, "ChatGPT 订阅", 0, 93, 290);
            accountHint = Copy(p, "", 0, 116, 332, 49, 13, Ink.Muted, false);
            login = ButtonFor(p, "登录 Codex", 350, 111, 132, 38, false, Login);
            Rule(p, 192);
            Caption(p, "OpenAI API Key", 0, 217, 310);
            storageInfo = Copy(p, "", 0, 242, PageWidth, 42, 13, Ink.Muted, false);
            secret = Place(p,new Entry(S(9)),0,293,332,39);
            secret.Box.AccessibleName = "OpenAI API Key";
            secret.Box.Font = Face(14,false);
            secret.Box.UseSystemPasswordChar = true;
            secret.Box.MaxLength = 2048;
            secret.Box.ContextMenu = new ContextMenu();
            secret.Box.ContextMenu.MenuItems.Add("粘贴", delegate { secret.Box.Paste(); });
            secret.Box.ContextMenu.MenuItems.Add("清空", delegate { secret.Box.Clear(); secret.Box.ClearUndo(); });
            secret.Box.ImeMode = ImeMode.Disable;
            keyButton = ButtonFor(p, "保存密钥", 350, 293, 132, 39, true, SaveKey);
            Copy(p, "密钥仅通过标准输入交给 Hub，保存至本机 Windows 凭据管理器。", 0, 338, PageWidth, 46, 12, Ink.Muted, false);
            ButtonFor(p, "刷新连接状态", 0, 410, 135, 38, false, async delegate { await RefreshStatus(); });
            login.Enabled = secret.Enabled = keyButton.Enabled = false;
        }

        void BuildAgents(Panel p)
        {
            Copy(p, "Agent 部署", 0, 0, 258, 38, 23, Ink.Body, true);
            ButtonFor(p, "重新扫描", 375, 1, 107, 35, false, async delegate { await RefreshScan(); });
            summary = Copy(p, "正在检测本机上的 Agent…", 0, 43, PageWidth, 26, 13, Ink.Muted, false);
            Rule(p, 78);
            targets = Place(p, new Panel { AutoScroll=true, AccessibleName="部署目标" }, 0, 82, PageWidth, 300);
            Rule(p, 386);
            guidance = Copy(p, "共享目录中的技能也可被其他兼容客户端发现。", 0, 392, 346, 60, 12, Ink.Muted, false);
            ButtonFor(p, "导出技能包", 359, 403, 123, 36, false, Export);
        }

        void AddTarget(Json target, int y, int width, Json receipt)
        {
            string id = Hub.Field(target,"id"), name = Hub.Field(target,"name");
            bool detected = Hub.Flag(target,"detected"), installed = Hub.Flag(target,"installed");
            bool allowed = Hub.Eligible(target), update = Hub.Flag(target,"update");
            var row = Place(targets,new Panel(),0,y,width,59);
            var check = Place(row,new CheckBox { AccessibleName=name, Enabled=allowed, Text="",
                CheckAlign=ContentAlignment.MiddleCenter, UseVisualStyleBackColor=false }, 2, 9, 33, 42);
            boxes.Add(id,check);
            var title = Copy(row,name,40,4,width-169,25,14, detected ? Ink.Body : Ink.Muted,true);
            var badge = RightLabel(row,"",width-132,4,120,25,12,Ink.Muted,true);
            badge.Text = !detected ? "未检测到" : allowed ? update ? "可更新" : "可安装" :
                installed && !update ? "已安装" : "暂不可安装";
            badge.ForeColor = allowed ? Ink.Accent : installed && detected && !update ? Ink.Good : Ink.Muted;
            string path = Hub.Field(target,"path");
            string reason = Hub.Field(target,"reason");
            if (detected && !allowed && String.IsNullOrWhiteSpace(path) && reason.Contains("导入"))
                badge.Text = "手动导入";
            if (receipt != null)
            {
                bool success = Hub.Flag(receipt,"success");
                badge.Text = success ? "部署成功" : "未完成";
                badge.ForeColor = success ? Ink.Good : Ink.Error;
                if (!success) reason = Hub.Field(receipt,"reason");
            }
            string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile).TrimEnd('\\');
            if (home.Length > 0 && path.StartsWith(home+"\\", StringComparison.OrdinalIgnoreCase)) path = "~"+path.Substring(home.Length);
            string line = !String.IsNullOrEmpty(reason) && (!allowed || receipt != null) ? reason : path;
            if (String.IsNullOrWhiteSpace(line)) line = detected ? "安装位置由 Hub 管理" : "未找到可用的客户端";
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
                throw new Hub.Failure("客户端清单不完整，请重新扫描。");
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
                    Copy(targets,"没有发现部署目标。你仍可导出技能包。",0,94,PageWidth,46,14,Ink.Muted,false);
            }
            finally { targets.ResumeLayout(true); }
            if (receipts.Length == 0)
                foreach (var item in agents.Where(Hub.Eligible)) boxes[Hub.Field(item,"id")].Checked = true;
            int count = agents.Count(t => Hub.Flag(t,"detected"));
            summary.Text = "已检测到 " + count + " 个 Agent，其中 " + agents.Count(Hub.Eligible) + " 个可安装或更新。";
            guidance.Text = managed ? "部署会在共享技能库登记本机，兼容的 Agent 可共同发现。" :
                "兼容的 Agent 可共同发现共享技能。\n部署时保留已有修改，不重启客户端。";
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
            string verb = updates == 0 ? "安装所选" : updates == count ? "更新所选" : "安装或更新";
            install.Text = verb + (count == 0 ? "" : " (" + count + ")");
            install.AccessibleName = install.Text;
            install.Enabled = !busy && count > 0;
            if (page == 0 && !busy)
                SetNote(count > 0 ? "已选 " + count + " 个 Agent。将部署 Skill 和命令行工具。" :
                    !scanned ? "扫描本机后，选择要部署的 Agent。" :
                    agents.Any(Hub.Eligible) ? "勾选目标后，一键部署 Skill 和命令行工具。" :
                    "没有可部署的目标。可重新扫描或导出技能包。", Ink.Muted);
        }

        async Task Scan(Json[] results)
        {
            scanned = false;
            targets.Enabled = false;
            summary.Text = "正在检测本机上的 Agent…";
            try
            {
                DisplayTargets(await Hub.Call("agents scan", null, true), results);
                targets.Enabled = true;
            }
            finally
            {
                if (!scanned) summary.Text = "未完成扫描。可重新扫描或导出技能包。";
            }
        }

        Task RefreshScan()
        {
            return Guard("正在检测本机上的 Agent…", async delegate {
                await Scan(new Json[0]);
                SetNote(agents.Any(Hub.Eligible) ? "已选中可用目标，点击安装即可部署。" :
                    "没有可部署的目标。可重新扫描或导出技能包。",Ink.Muted);
            });
        }

        string DeploymentInput()
        {
            var ids = Selected();
            if (ids.Length == 0) throw new Hub.Failure("请选择检测到的可安装或更新目标。");
            return new JavaScriptSerializer().Serialize(new Json {{"targets",ids}});
        }

        async void Deploy(object o, EventArgs e)
        {
            await Guard("正在部署所选 Agent 的 Skill 和命令行工具…", async delegate {
                var ids = Selected();
                string input = DeploymentInput();
                scanned = false;
                targets.Enabled = false;
                Json reply = await Hub.Call("agents deploy --stdin",input,true);
                Json[] results = Hub.Rows(reply,"results");
                bool confirmed = results.Length == ids.Length && results.All(r =>
                    ids.Contains(Hub.Field(r,"id")) && r.ContainsKey("success") && r["success"] is bool);
                await Scan(confirmed ? results : new Json[0]);
                if (!confirmed) throw new Hub.Failure("部署回执不完整。请核对上方的最新扫描结果。");
                int ok = results.Count(r => Hub.Flag(r,"success"));
                SetNote(ok == ids.Length ? "已部署到 " + ok + " 个 Agent。请在新会话中使用。" :
                    "成功 " + ok + " 个，未完成 " + (ids.Length - ok) + " 个。请查看列表中的原因。",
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
            else if (index == 1) SetNote("本机凭据由 Windows 管理，窗口不会显示已保存的密钥。", Ink.Muted);
            else
            {
                SetNote("时间均为本机时间。额度仅在首次查看和手动刷新时查询。", Ink.Muted);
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
            Copy(p,"额度与用量",0,0,260,38,23,Ink.Body,true);
            ButtonFor(p,"刷新额度",375,1,107,35,false,delegate { ReadQuota(); });
            stamp = Copy(p,"首次查看时查询",0,39,PageWidth,26,12,Ink.Muted,false);
            var card = Place(p,new Panel { BackColor=Ink.Fog },0,77,PageWidth,83);
            Copy(card,"ChatGPT 套餐",13,9,121,22,12,Ink.Muted,false);
            remainingTitle = Copy(card,"生图剩余",145,9,132,22,12,Ink.Muted,false);
            resetTitle = Copy(card,"生图重置时间",292,9,181,22,12,Ink.Muted,false);
            plan = Copy(card,"未提供",13,33,121,35,18,Ink.Body,true);
            imageRemaining = Copy(card,"未提供",145,33,142,35,16,Ink.Body,true);
            imageReset = Copy(card,"未提供",292,33,181,35,15,Ink.Body,true);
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
            Copy(p,"本机成功生图",0,312,PageWidth,28,15,Ink.Body,true);
            string[] fields = {"今日","累计","通过订阅","通过 API"};
            for (int i=0;i<4;i++)
            {
                int x = i*122;
                Copy(p,fields[i],x,348,115,23,12,Ink.Muted,false);
                totals[i] = Copy(p,"未提供",x,370,115,39,22,Ink.Body,true);
            }
            Copy(p,"仅统计这台电脑上通过 GPT-Image Hub 成功生图的次数。",0,416,PageWidth,33,12,Ink.Muted,false);
        }

        const string Absent = "未提供";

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
            return DateTimeOffset.FromUnixTimeSeconds(seconds).ToLocalTime()
                .ToString(shortDate ? "M月d日 HH:mm" : "yyyy-MM-dd HH:mm",CultureInfo.InvariantCulture);
        }

        static string Duration(int minutes)
        {
            if (minutes <= 0) return "";
            if (minutes % 1440 == 0) return (minutes/1440)+" 天";
            if (minutes % 60 == 0) return (minutes/60)+" 小时";
            return minutes+" 分钟";
        }

        void DisplayQuota(Json data)
        {
            string tier = Hub.Field(data,"plan").Trim();
            bool pro = tier.Equals("pro",StringComparison.OrdinalIgnoreCase);
            plan.Text = tier == "" ? Absent : CultureInfo.InvariantCulture.TextInfo.ToTitleCase(tier.ToLowerInvariant());
            Json image = Hub.Object(data,"image");
            bool provided = Hub.Flag(image,"available");
            decimal? left = Measure(image,"remaining"), limit = Measure(image,"limit");
            remainingTitle.Text = "生图剩余";
            resetTitle.Text = "生图重置时间";
            imageRemaining.Text = !provided ? Absent : left.HasValue ?
                left.Value.ToString("0") + (limit.HasValue ? " / "+limit.Value.ToString("0") : "") :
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
                    remainingTitle.Text = "共享剩余";
                    imageRemaining.Text = Percent(period);
                    resetTitle.Text = "下次重置";
                    imageReset.Text = Reset(period,true);
                }
                weekly |= shared;
                string label = shared ? "ChatGPT 与 Codex 共享周额度" :
                    "账户用量窗口" + (minutes > 0 ? " · "+Duration(minutes) : "");
                windows[i].Text = present || i==0 ? label : "";
                string percent = Percent(period);
                percents[i].Text = present ? (percent == Absent ? Absent : "剩余 "+percent) : i == 0 ? Absent : "";
                string reset = Reset(period);
                resets[i].Text = present ? reset == Absent ? "重置时间未提供" : reset+" 重置" : "";
                if (shared && !provided && active.Length == 1)
                {
                    percents[i].Text = "";
                    resets[i].Text = "每 7 天重置";
                }
            }
            decimal? amount = active.Length == 1 ? Measure(active[0],"remainingPercent") : null;
            track.Visible = amount.HasValue && amount <= 100;
            bar.Width = amount.HasValue && amount <= 100 ? (int)Math.Round(track.Width * amount.Value / 100) : 0;
            usageHint.Text = weekly ? "共享周额度包括生图等任务，无法换算成张数。" :
                active.Length == 0 ? "暂时没有可用的账户用量窗口。" : "账户用量窗口按上游返回的时长展示，无法换算成生图张数。";
            if (!provided) usageHint.Text += "\n上游未提供独立的生图张数和重置时间。";
            Json local = Hub.Object(data,"local");
            string[] names = {"today","total","subscription","api"};
            for (int i=0;i<totals.Length;i++)
            {
                decimal? value = Measure(local,names[i]);
                totals[i].Text = Hub.Flag(local,"available") && value.HasValue ? value.Value.ToString("#,0") : Absent;
                totals[i].Font = Face(totals[i].Text==Absent ? 15 : 22,true);
                totals[i].ForeColor = totals[i].Text==Absent ? Ink.Muted : Ink.Body;
            }
        }

        async void ReadQuota()
        {
            if (busy) return;
            quotaRead = true;
            await Guard("正在查询账号额度和本机记录…",async delegate {
                string now = DateTime.Now.ToString("yyyy-MM-dd HH:mm",CultureInfo.InvariantCulture);
                stamp.Text = "正在读取…";
                bool success = false;
                try
                {
                    DisplayQuota(await Hub.Call("quota",null,true));
                    success = true;
                    stamp.Text = "最近查询  " + now + "  ·  本机时间";
                    SetNote("仅在首次查看和点击刷新时查询额度。",Ink.Muted);
                }
                finally
                {
                    if (!success) { DisplayQuota(new Json()); stamp.Text = "查询失败，请手动刷新。"; }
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
            catch (Exception) { SetNote("操作结果未知，请检查 CLI 后重新扫描或刷新。",Ink.Error); }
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
            subInfo.Text = !statusKnown || subError ? "状态未知" : signedIn ? "已登录" : "未连接";
            apiInfo.Text = !statusKnown ? "状态未知" : fromEnv ? hasKey ? "环境密钥" : "密钥不可用" : hasKey ? "已配置" : "未配置";
            subInfo.ForeColor = signedIn ? Color.FromArgb(130,232,202) : Ink.Pale;
            apiInfo.ForeColor = hasKey ? Color.FromArgb(130,232,202) : Ink.Pale;
            login.Enabled = statusKnown && codex && !signedIn && !subError;
            login.Text = signedIn ? "已登录" : "登录 ChatGPT";
            accountHint.Text = !statusKnown ? "暂时无法读取连接状态。" : signedIn ?
                "已通过 Codex 连接 ChatGPT。\n可在额度与用量页查看套餐信息。" :
                !codex ? "未检测到 Codex，请安装官方客户端后刷新。" :
                subError ? "未能确认 Codex 登录状态，请检查客户端后刷新。" :
                "使用官方 Codex 设备码登录。\n请在浏览器中完成授权。";
            keyButton.Enabled = secret.Enabled = statusKnown && !fromEnv;
            keyButton.Text = storedKey ? "替换密钥" : "保存密钥";
            storageInfo.Text = !statusKnown ? "请先检查 CLI 状态。" : fromEnv ?
                "当前使用 GPT_IMAGE_HUB_API_KEY 环境变量。\n启用期间无法替换本机保存的密钥。" :
                storedKey ? "已保存项目密钥。只有替换时才需要输入新密钥。" : "请输入 OpenAI 项目密钥。API 按实际用量单独计费。";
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
                if (!statusKnown) throw new Hub.Failure("此 CLI 版本未提供完整的状态信息。");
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
            if (page == 1) SetNote("正在检查本机登录和凭据状态…",Ink.Muted);
            try {
                await ReadStatus();
                if (!IsDisposed && page == 1) SetNote("已更新本机状态。",Ink.Good);
            }
            catch (Exception) {
                if (!IsDisposed && page == 1) SetNote("暂时无法读取账号信息，请检查配套 CLI。", Ink.Error);
            }
        }

        async void Login(object o, EventArgs e)
        {
            await Guard("请在 Codex 官方窗口和浏览器中完成登录。", async delegate {
                if (!Hub.Installed) throw new Hub.Failure("未找到配套的 CLI。");
#if !OFFLINE
                using (var child = Process.Start(new ProcessStartInfo(Hub.Exe, "login") {
                    UseShellExecute=true, WorkingDirectory=AppDomain.CurrentDomain.BaseDirectory,
                    WindowStyle=ProcessWindowStyle.Normal }))
                {
                    await Task.Run(() => child.WaitForExit());
                    if (child.ExitCode != 0) throw new Hub.Failure("尚未完成登录，请检查官方 Codex 客户端。");
                }
#endif
                await ReadStatus();
                SetNote(signedIn ? "已连接 ChatGPT。" : "尚未检测到 ChatGPT 登录。", signedIn ? Ink.Good : Ink.Error);
            });
        }

        async void SaveKey(object o, EventArgs e)
        {
            string value = secret.Box.Text.Trim();
            secret.Box.Clear();
            secret.Box.ClearUndo();
            if (value.Length == 0 || fromEnv || !statusKnown) { SetNote("请输入项目密钥。", Ink.Error); return; }
            bool replace = storedKey;
            if (replace && !Ask("替换本机密钥", "确认替换 GPT-Image Hub 已保存的 OpenAI 项目密钥？其他应用的账号设置保持不变。")) return;
            await Guard("正在写入本机凭据管理器…", async delegate {
                try { await Hub.Call(replace ? "key set --stdin --replace" : "key set --stdin", value, false); }
                finally { value = null; }
                await ReadStatus();
                SetNote(storedKey ? "本机密钥已保存，未验证 API 权限。" : "未能确认本机密钥状态，请刷新。", storedKey ? Ink.Good : Ink.Error);
            });
        }

        async void Export(object o, EventArgs e)
        {
            using (var dlg = new FolderBrowserDialog { Description = "选择导出目录，将创建技能文件夹和 ZIP，含本机 CLI，不含账号和密钥。" })
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                string folder = dlg.SelectedPath;
                if (!Hub.IsLocal(folder)) { SetNote("请选择本机导出目录。", Ink.Error); return; }
                await Guard("正在导出技能包…", async delegate {
                    await Hub.Call("skill export --dir " + Hub.QuoteDirectory(folder), null, false);
                    try
                    {
                        await Task.Run(() => Hub.Archive(folder));
                        SetNote("已导出文件夹和 gpt-image-hub.zip，不含账号。", Ink.Good);
                    }
                    catch (IOException) { SetNote("文件夹已导出。ZIP 同名或不可写，未覆盖。",Ink.Error); }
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
                {"reason",found ? "" : "未找到客户端或用户目录"},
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
            var json = new JavaScriptSerializer();
            var data = json.Deserialize<Json>(json.Serialize(new Json {{"targets",list},{"managed",true}}));
            DisplayTargets(data,new Json[0]);
            if (!install.Enabled || Selected().Length != 4 || boxes["claude"].Enabled || boxes["qwen"].Enabled || boxes["workbuddy"].Enabled || boxes["doubao"].Enabled)
                throw new Exception("Availability guard");
            Snap(dir,"agents");
            boxes["cursor"].Checked = boxes["grok"].Checked = false;
            if (DeploymentInput() != "{\"targets\":[\"codex\",\"opencode\"]}") throw new Exception("Deployment payload");
            list[0]["installed"] = list[0]["update"] = true;
            DisplayTargets(new Json {{"targets",list},{"managed",false}},new Json[0]);
            boxes["opencode"].Checked = boxes["cursor"].Checked = boxes["grok"].Checked = false;
            if (!install.Text.StartsWith("更新所选")) throw new Exception("Update action");
            var receipts = new [] {
                new Json {{"id","codex"},{"success",true},{"reason",""}},
                new Json {{"id","opencode"},{"success",false},{"reason","已有修改，已保留原文件。"}}
            };
            list[0]["canInstall"] = list[0]["update"] = false;
            list[1]["canInstall"] = false;
            DisplayTargets(new Json {{"targets",list},{"managed",false}},receipts);
            if (install.Enabled || boxes["opencode"].Enabled || boxes["codex"].Enabled)
                throw new Exception("Scan did not clear invalid selections");
            SetNote("成功 1 个，未完成 1 个。请查看列表中的原因。",Ink.Error);
            Snap(dir,"results");
            DisplayTargets(new Json {{"targets",new Json[0]},{"managed",false}},new Json[0]);
            if (install.Enabled || Selected().Length > 0) throw new Exception("Empty list");
            Snap(dir,"empty");

            Switch(1);
            Snap(dir,"account");
            status["keySource"] = "environment";
            DisplayStatus(status);
            if (keyButton.Enabled || secret.Enabled) throw new Exception("Environment key guard");
            status["subscription"] = false;
            status["keySource"] = "credential";
            status["storedKey"] = status["apiKey"] = true;
            DisplayStatus(status);
            if (!login.Enabled || keyButton.Text != "替换密钥") throw new Exception("Account status");
            status["codexInstalled"] = false;
            DisplayStatus(status);
            if (login.Enabled) throw new Exception("Login availability");
            Snap(dir,"missing");
            secret.Box.Text="fixture";
            Switch(2);
            if (quotaRead) throw new Exception("Unexpected network lookup during preview");
            if (secret.Box.CanUndo || secret.Box.TextLength>0) throw new Exception("Key retained");
            stamp.Text = "最近查询  2026-12-26 10:30  ·  本机时间";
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
                !windows[0].Text.Contains("共享周额度") || remainingTitle.Text != "共享剩余" || resetTitle.Text != "下次重置" || totals[0].Text != "0")
                throw new Exception("Shared quota labels");
            Snap(dir,"quota");
            quota["plan"]="plus";
            quota["codex"] = new Json {{"primary",new Json {{"remainingPercent",0},{"windowDurationMins",300}}},{"secondary",period}};
            quota["image"] = new Json {{"available",true},{"remaining",5},{"limit",10},{"resetsAt",1798761600}};
            DisplayQuota(quota);
            if (remainingTitle.Text != "生图剩余" || windows[1].Text.Contains("共享") || !windows[0].Text.Contains("5 小时") ||
                !windows[1].Text.Contains("7 天") || percents[0].Text != "剩余 0%" ||
                imageRemaining.Text != "5 / 10" || imageReset.Text == Absent) throw new Exception("Separate quotas");
            Snap(dir,"limits");
            DisplayQuota(new Json());
            if (track.Visible || imageRemaining.Text != Absent || totals[1].Text != Absent || plan.Text != Absent ||
                percents[1].Text != "") throw new Exception("No stale quota");
            Snap(dir,"unavailable");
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
                if (!bytes.ToArray().SequenceEqual(new UTF8Encoding(false).GetBytes(Fixture))) return 1;
            }
            Console.OutputEncoding = new UTF8Encoding(false);
            Console.WriteLine("{\"marker\":\"通过\"}");
            return 0;
        }

        internal static int Run(string path)
        {
            Json result = Hub.Call("--pipe-test", Fixture, true).GetAwaiter().GetResult();
            if (Hub.Field(result,"marker") != "通过") throw new Exception("UTF-8 pipe verification");
            foreach (var dpi in new [] {100,150})
            {
                string dir=Path.Combine(path,dpi.ToString());
                Directory.CreateDirectory(dir);
                using (var form=new HubForm(dpi/100f))
                {
                    form.RunChecks(dir);
                    if (dpi == 100)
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
