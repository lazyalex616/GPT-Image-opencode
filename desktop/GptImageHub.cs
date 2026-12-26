// Windows management prototype. Commands and billing decisions belong to the Rust CLI.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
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
        internal static readonly string Home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        internal static readonly string Shared = Path.Combine(Home, ".agents", "skills");
        internal static bool Installed { get { return File.Exists(Exe); } }
        internal static bool Managed { get { return File.Exists(Path.Combine(Shared, "skill-registry", "registry.json")); } }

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

        // Only conventional local PATH entries qualify. Never resolve a network share here.
        internal static bool Found(string name)
        {
            bool codex = name == "codex";
            string explicitBin = codex ? Environment.GetEnvironmentVariable("CODEX_BIN") : null;
            if (explicitBin != null)
            {
                return IsLocal(explicitBin) && File.Exists(explicitBin);
            }
            foreach (var entry in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
            {
                string dir = entry.Trim().Trim('"');
                if (!IsLocal(dir)) continue;
                try {
                    foreach (string ext in codex ? new [] { ".exe" } : new [] { ".exe", ".cmd", ".ps1", ".bat" })
                        if (File.Exists(Path.Combine(dir, name + ext))) return true;
                }
                catch (ArgumentException) { }
            }
            return false;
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

        internal static bool PlanAgrees(Json plan, string mode, string format)
        {
            object paid;
            string route = Field(plan, "route");
            if (!plan.TryGetValue("paid", out paid) || !(paid is bool)) return false;
            if (route != "api" && route != "subscription") return false;
            if ((mode != "auto" && mode != route) || (route == "api") != (bool)paid) return false;
            return Field(plan, "format") == format;
        }

        internal static bool PlanMatches(Json plan, Json job, string format, int count)
        {
            return PlanAgrees(plan, Field(job,"mode"), format) &&
                new [] { "size", "quality", "background", "aspectRatio" }.All(k => Field(job,k) == Field(plan,k)) &&
                Field(job,"frame_count") == Field(plan,"frameCount") &&
                Field(job,"frame_duration_ms") == Field(plan,"frameDurationMs") &&
                Field(plan,"references") == count.ToString(CultureInfo.InvariantCulture);
        }

        internal sealed class Failure : Exception
        {
            internal Failure(string text) : base(text) {}
        }

        // Never echo raw stdout, stderr, command lines or exception data into the UI.
        static Failure Classify(string command, string error)
        {
            if (command.StartsWith("key ", StringComparison.Ordinal))
                return new Failure("保存失败。请检查密钥或凭据管理器，确认是否允许替换已有密钥。");
            if (command.StartsWith("generate ", StringComparison.Ordinal))
                return new Failure("未确认生成结果。请先检查输出目录和用量，避免重复提交。");
            if (command.StartsWith("skill ", StringComparison.Ordinal))
                return new Failure("操作未完成。请检查目录权限、同名文件及本机技能登记规则。");
            string lower = error.ToLowerInvariant();
            if (lower.Contains("login") || lower.Contains("sign in"))
                return new Failure("请先在账号页登录 ChatGPT，并刷新状态。");
            if (lower.Contains("api key") || lower.Contains("api_key"))
                return new Failure("此任务需要 OpenAI API Key。请先在账号页配置。");
            if (lower.Contains("32000") || lower.Contains("input too large"))
                return new Failure("画面描述和构图要求合计过长，请缩短描述。");
            if (lower.Contains("local path")) return new Failure("请选择本机目录和图片文件。");
            if (lower.Contains("size") || lower.Contains("dimension"))
                return new Failure("尺寸不可用。请更换尺寸或改为自动选择。");
            if (lower.Contains("codex"))
                return new Failure("请检查 Codex CLI 是否已安装并登录。");
            return new Failure("无法完成操作。请核对通道、参数和本机 CLI 版本。");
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
                    // The CLI owns transport timeouts. Never kill a submitted generation or replay it.
                    child.WaitForExit();
                    if (child.ExitCode != 0) throw Classify(command, stderr.Result);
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
        internal bool Nav;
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
            if (Nav) area.Inflate(-Radius * 2, 0);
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
        const int PageHeight = 510;
        readonly float scale;
        readonly Panel side;
        readonly Panel[] pages = new Panel[3];
        readonly ActionButton[] tabs = new ActionButton[3];
        readonly List<Font> fonts = new List<Font>();
        Label subInfo, apiInfo, accountHint, storageInfo, skillInfo, notice, count, shapeLabel, shapeNote, durationLabel, delayLabel;
        Label[] appStates;
        Entry brief, secret, output;
        ComboBox mode, model, format, size, quality, background, ratio, frames, delay;
        ActionButton login, keyButton, install, openFolder, submit, selectImages;
        string[] references = new string[0];
        string lastOutput;
        bool signedIn, hasKey, storedKey, fromEnv, registered, statusKnown, engine, busy, changing;
        int page;
        readonly string[] names = { "OpenCode", "Codex", "Qwen Code", "Claude Code" };
        readonly string[] commands = { "opencode", "codex", "qwen", "claude" };
        readonly string[] routes = { "subscription", "auto", "api" };
        readonly string[] variants = { "", "gpt-image-2.6-flare", "gpt-image-2.6-sunburst" };
        readonly string[] formats = { "png", "gif", "webp", "jpeg" };
        readonly string[] qualities = { "", "low", "medium", "high", "xhigh", "max" };
        readonly string[] backgrounds = { "", "transparent", "opaque" };

        int S(int n) { return (int)Math.Round(scale * n); }
        Font Face(int size, bool bold)
        {
            var font = new Font("Microsoft YaHei UI", size * scale, bold ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Pixel);
            fonts.Add(font);
            return font;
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

        Entry Input(Control host, string name, int x, int y, int w, int h, bool multi)
        {
            var field = new Entry(S(9));
            field.Box.AccessibleName = name;
            field.Box.Font = Face(14, false);
            field.Box.Multiline = multi;
            field.Box.AcceptsReturn = multi;
            field.Box.ScrollBars = multi ? ScrollBars.Vertical : ScrollBars.None;
            return Place(host, field, x, y, w, h);
        }

        ComboBox SelectBox(Control host, string name, int x, int y, int w, params string[] values)
        {
            var item = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Font = Face(13, false),
                FlatStyle = FlatStyle.Flat, BackColor = Ink.Fog, ForeColor = Ink.Body, AccessibleName = name,
                DrawMode = DrawMode.OwnerDrawFixed, ItemHeight = S(28), IntegralHeight = true };
            item.DrawItem += delegate(object sender, DrawItemEventArgs e) {
                if (e.Index < 0) return;
                bool selected = item.Enabled && item.DroppedDown && (e.State & DrawItemState.Selected) != 0;
                Color bg = selected ? Ink.Accent : Ink.Fog;
                using (var brush = new SolidBrush(bg)) e.Graphics.FillRectangle(brush, e.Bounds);
                TextRenderer.DrawText(e.Graphics, item.Items[e.Index].ToString(), item.Font, Rectangle.Inflate(e.Bounds, -S(6), 0),
                    selected ? Color.White : item.Enabled ? Ink.Body : Ink.Muted,
                    TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis);
            };
            item.Items.AddRange(values);
            item.SelectedIndex = 0;
            return Place(host, item, x, y, w, 34);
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
            string[] nav = { "图像创作", "账号连接", "Agent 接入" };
            for (int i=0; i<3; i++)
            {
                int n = i;
                tabs[i] = ButtonFor(side, nav[i], 11, 98+i*49, 132, 41, false, delegate { Switch(n); });
                tabs[i].Nav = true;
                pages[i] = Place(this, new Panel { BackColor = Color.White }, 0, 0, PageWidth, PageHeight);
                pages[i].Visible = false;
            }
            Place(side, new Panel { BackColor = Color.FromArgb(56, 72, 100) }, 18, 417, 118, 1);
            Copy(side, "ChatGPT", 16, 434, 116, 22, 13, Color.White, true);
            subInfo = Copy(side, "正在检查", 16, 455, 126, 20, 12, Ink.Pale, false);
            Copy(side, "OpenAI API", 16, 488, 116, 22, 13, Color.White, true);
            apiInfo = Copy(side, "正在检查", 16, 509, 126, 20, 12, Ink.Pale, false);
            for (int i=0; i<3; i++) pages[i].SetBounds(S(178),S(18),S(PageWidth),S(455));
            BuildComposer(pages[0]);
            BuildAccounts(pages[1]);
            BuildAgents(pages[2]);
            Place(this, new Panel { BackColor = Ink.Line }, 178, 478, PageWidth, 1);
            notice = Copy(this, "", 178, 490, 336, 54, 12, Ink.Muted, false);
            submit = ButtonFor(this, "预检并生成", 527, 496, 133, 41, true, Generate);
            openFolder = ButtonFor(this, "查看文件", 421, 496, 92, 41, false, ShowFolder);
            openFolder.Visible = false;
            Switch(0);
            UpdateFields();
            ResumeLayout();
#if !OFFLINE
            Shown += async delegate { await RefreshAll(); };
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
                foreach (var f in fonts) f.Dispose();
            }
            base.Dispose(disposing);
        }

        void BuildComposer(Panel p)
        {
            Copy(p, "图像创作", 0, 0, 260, 38, 23, Ink.Body, true);
            selectImages = ButtonFor(p, "＋ 参考图", 359, 2, 123, 34, false, PickImages);
            Caption(p, "描述画面", 0, 49, 155);
            count = Copy(p, "0 / 32000", 293, 49, 189, 22, 12, Ink.Muted, false);
            count.TextAlign = ContentAlignment.MiddleRight;
            brief = Input(p, "画面描述", 0, 76, PageWidth, 92, true);
            brief.Box.MaxLength = 64000;
            brief.Box.TextChanged += delegate {
                string text = brief.Box.Text;
                int length = text.Length - text.Count(c => Char.IsLowSurrogate(c));
                count.Text = length + " / 32000";
                count.ForeColor = length > 32000 ? Ink.Error : Ink.Muted;
            };
            Caption(p, "生成通道", 0, 182, 155);
            Caption(p, "图像模型", 170, 182, 165);
            Caption(p, "文件格式", 362, 182, 120);
            mode = SelectBox(p, "生成通道", 0, 208, 156, "ChatGPT 订阅", "自动分流", "OpenAI API");
            model = SelectBox(p, "图像模型", 170, 208, 178, "自动", "2.6 Flare", "2.6 Sunburst");
            format = SelectBox(p, "文件格式", 362, 208, 120, "PNG", "GIF");
            Caption(p, "原始尺寸", 0, 251, 156);
            Caption(p, "生成画质", 170, 251, 170);
            Caption(p, "背景", 362, 251, 120);
            size = SelectBox(p, "原始尺寸", 0, 277, 156, "自动");
            quality = SelectBox(p, "生成画质", 170, 277, 178, "自动", "低", "中", "高", "超高", "最高");
            background = SelectBox(p, "背景", 362, 277, 120, "自动", "透明", "不透明");
            shapeLabel = Caption(p, "画面比例", 0, 320, 155);
            ratio = SelectBox(p, "画面比例", 0, 346, 156, "自动", "1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9");
            shapeNote = Copy(p, "", 170, 337, 312, 46, 12, Ink.Muted, false);
            frames = SelectBox(p, "GIF 帧数", 0, 346, 156, Enumerable.Range(2, 15).Select(n => n.ToString()).ToArray());
            frames.SelectedIndex = 7;
            delayLabel = Caption(p, "每帧时长（毫秒）", 170, 320, 180);
            delay = SelectBox(p, "每帧时长（毫秒）", 170, 346, 178, "20", "40", "60", "80", "100", "120", "150", "200", "250", "300", "350", "500", "1000", "2000");
            delay.SelectedIndex = 7;
            durationLabel = Copy(p, "", 362, 345, 120, 34, 12, Ink.Muted, false);
            Caption(p, "保存位置", 0, 390, 148);
            output = Input(p, "输出文件", 0, 416, 392, 37, false);
            output.Box.ReadOnly = true;
            output.Box.BackColor = Color.White;
            output.Box.Font = Face(12, false);
            output.Box.Text = NewName("png");
            ButtonFor(p, "另存为", 401, 416, 81, 37, false, Browse);
            foreach (var box in new [] { mode, format, model, quality, size, frames, delay })
                box.SelectedIndexChanged += delegate { UpdateFields(); };
        }

        void BuildAccounts(Panel p)
        {
            Copy(p, "账号连接", 0, 0, PageWidth, 38, 23, Ink.Body, true);
            Copy(p, "两种方式可以同时配置。每次生成前都会显示实际通道。", 0, 42, PageWidth, 28, 13, Ink.Muted, false);
            Caption(p, "ChatGPT 订阅", 0, 93, 290);
            accountHint = Copy(p, "", 0, 116, 332, 49, 13, Ink.Muted, false);
            login = ButtonFor(p, "登录 Codex", 350, 111, 132, 38, false, Login);
            Rule(p, 192);
            Caption(p, "OpenAI API Key", 0, 217, 310);
            storageInfo = Copy(p, "", 0, 242, PageWidth, 42, 13, Ink.Muted, false);
            secret = Input(p, "OpenAI API Key", 0, 293, 332, 39, false);
            secret.Box.UseSystemPasswordChar = true;
            secret.Box.MaxLength = 2048;
            secret.Box.ContextMenu = new ContextMenu();
            secret.Box.ContextMenu.MenuItems.Add("粘贴", delegate { secret.Box.Paste(); });
            secret.Box.ContextMenu.MenuItems.Add("清空", delegate { secret.Box.Clear(); secret.Box.ClearUndo(); });
            secret.Box.ImeMode = ImeMode.Disable;
            keyButton = ButtonFor(p, "保存密钥", 350, 293, 132, 39, true, SaveKey);
            Copy(p, "密钥由命令行写入本机凭据管理器。请勿把密钥填入画面描述。", 0, 338, PageWidth, 46, 12, Ink.Muted, false);
            ButtonFor(p, "刷新连接状态", 0, 410, 135, 38, false, async delegate { await RefreshAll(); });
        }

        void BuildAgents(Panel p)
        {
            Copy(p, "Agent 接入", 0, 0, PageWidth, 38, 23, Ink.Body, true);
            Copy(p, "根据本机 PATH 检查命令。检测到客户端不代表已加载技能。", 0, 42, PageWidth, 28, 13, Ink.Muted, false);
            for (int i = 0; i < 4; i++)
            {
                int y = 85 + 44*i;
                Caption(p, names[i], 0, y+6, 142);
                if (appStates == null) appStates = new Label[names.Length];
                appStates[i] = Copy(p, "", 149, y+4, 137, 27, 13, Ink.Muted, false);
                Copy(p, i==3 ? "可导出后手动接入" : "支持共享 Skill", 288, y+4, 194, 27, 13, Ink.Muted, false);
                Rule(p,y+41);
            }
            Caption(p, "共享 Skill", 0, 277, 225);
            skillInfo = Copy(p, "", 0, 301, PageWidth, 56, 13, Ink.Muted, false);
            install = ButtonFor(p, "安装共享 Skill", 0, 371, 149, 39, true, Install);
            ButtonFor(p, "导出技能包", 160, 371, 134, 39, false, Export);
            ButtonFor(p, "重新检测", 305, 371, 111, 39, false, async delegate { await RefreshAll(); });
            Copy(p, "其他支持本地导入的客户端可使用导出的技能包。", 0, 421, PageWidth, 27, 12, Ink.Muted, false);
        }

        static string NewName(string fmt)
        {
#if OFFLINE
            string folder = @"D:\Artwork";
#else
            string folder = Environment.GetFolderPath(Environment.SpecialFolder.MyPictures,
                Environment.SpecialFolderOption.DoNotVerify);
            if (!Hub.IsLocal(folder) || !Directory.Exists(folder)) folder = Hub.Home;
#endif
            return Path.Combine(folder, "GPT-Image-" + DateTime.Now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture) + "." + fmt);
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
            submit.Visible = index == 0;
            openFolder.Visible = index == 0 && lastOutput != null;
            notice.Width = S(index == 0 ? lastOutput == null ? 336 : 238 : PageWidth);
            if (!statusKnown) SetNote("请在账号页刷新状态，并检查配套 CLI。", Ink.Error);
            else if (index == 0) DescribeRoute();
            else SetNote(index == 1 ? "凭据由本机管理，应用不会显示已保存的密钥。" : "安装后可在对应客户端检查加载状态。", Ink.Muted);
        }

        void SetNote(string message, Color color)
        {
            notice.Text = message;
            notice.ForeColor = color;
        }

        void DescribeRoute()
        {
            if (!engine) { SetNote("缺少配套的 gpt-image.exe，请检查安装目录。", Ink.Error); return; }
            bool paid = mode.SelectedIndex == 2 || format.SelectedIndex > 1 || size.SelectedIndex > 0 ||
                quality.SelectedIndex > 0 || model.SelectedIndex > 0;
            SetNote(paid ? "预计使用 API，提交前需单独确认费用。" : "使用订阅额度，预检不消耗生图额度。", paid ? Ink.Error : Ink.Muted);
        }

        static void Options(ComboBox box, string[] values)
        {
            string selected = box.Text;
            if (box.Items.Cast<string>().SequenceEqual(values)) return;
            box.BeginUpdate();
            try
            {
                box.Items.Clear();
                box.Items.AddRange(values);
                box.SelectedIndex = Math.Max(0, Array.IndexOf(values, selected));
            }
            finally { box.EndUpdate(); }
        }

        void UpdateFields()
        {
            if (changing) return;
            changing = true;
            try
            {
                bool exact = mode.SelectedIndex != 0;
                Options(format, exact ? new [] { "PNG", "GIF", "WebP", "JPEG" } : new [] { "PNG", "GIF" });
                bool gif = format.SelectedIndex == 1;
                if (!exact) { model.SelectedIndex = 0; quality.SelectedIndex = 0; }
                model.Enabled = size.Enabled = quality.Enabled = exact;
                Options(size, !exact ? new [] { "自动" } : gif ?
                    new [] { "自动", "512×512", "768×432", "432×768" } :
                    new [] { "自动", "1024×1024", "1536×1024", "1024×1536", "2048×1152", "2560×1440", "3840×2160", "2160×3840" });
                Options(background, format.SelectedIndex == 3 ? new [] { "自动" } : new [] { "自动", "透明", "不透明" });
                background.Enabled = format.SelectedIndex != 3;
                shapeLabel.Text = gif ? "动画帧数" : "画面比例";
                frames.Visible = delay.Visible = durationLabel.Visible = delayLabel.Visible = gif;
                ratio.Visible = shapeNote.Visible = !gif;
                ratio.Enabled = size.SelectedIndex == 0;
                if (!ratio.Enabled) ratio.SelectedIndex = 0;
                if (gif) durationLabel.Text = "循环 " + (Int32.Parse(frames.Text) * Int32.Parse(delay.Text) / 1000.0).ToString("0.##") + " 秒";
                else shapeNote.Text = !ratio.Enabled ? "已指定原始尺寸，画幅由像素比例决定。" :
                    exact ? "构图比例会写入提示词，实际尺寸以成图为准。" : "订阅自动选择模型、尺寸和画质。要手动设置，请切换到「自动分流」或 API。";
                output.Box.Text = Path.ChangeExtension(output.Box.Text, formats[format.SelectedIndex]);
                if (page == 0 && !busy && statusKnown) DescribeRoute();
            }
            finally { changing = false; }
        }

        bool Ask(string title, string body)
        {
#if OFFLINE
            throw new InvalidOperationException("No prompts in preview mode");
#else
            return MessageBox.Show(this, body, title, MessageBoxButtons.OKCancel,
                MessageBoxIcon.Information, MessageBoxDefaultButton.Button2) == DialogResult.OK;
#endif
        }

        async Task Guard(string progress, Func<Task> run)
        {
            if (busy) return;
            busy = true;
            pages[page].Enabled = side.Enabled = submit.Enabled = openFolder.Enabled = false;
            SetNote(progress, Ink.Muted);
            try { await run(); }
            catch (Hub.Failure err) { SetNote(err.Message, Ink.Error); }
            catch (Exception) { SetNote("操作无法确认，请检查 CLI 和输出目录，避免重复提交。", Ink.Error); }
            finally
            {
                busy = false;
                pages[page].Enabled = side.Enabled = submit.Enabled = openFolder.Enabled = true;
            }
        }

        void DisplayStatus(Json data, bool[] found, bool managed)
        {
            engine = Hub.Flag(data,"engine");
            bool subError = Hub.Flag(data,"statusError");
            signedIn = Hub.Flag(data,"subscription");
            hasKey = Hub.Flag(data,"apiKey");
            storedKey = Hub.Flag(data,"storedKey");
            fromEnv = Hub.Field(data,"keySource") == "environment";
            registered = Hub.Flag(data,"skill");
            subInfo.Text = !statusKnown || subError ? "状态未知" : signedIn ? "已登录" : "未连接";
            apiInfo.Text = !statusKnown ? "状态未知" : fromEnv ? hasKey ? "环境密钥" : "密钥不可用" : hasKey ? "已配置" : "未配置";
            subInfo.ForeColor = signedIn ? Color.FromArgb(130, 232, 202) : Ink.Pale;
            apiInfo.ForeColor = hasKey ? Color.FromArgb(130, 232, 202) : Ink.Pale;
            login.Enabled = statusKnown && found[1] && !signedIn && !subError;
            login.Text = signedIn ? "已登录" : "登录 Codex";
            accountHint.Text = !statusKnown ? "暂时无法读取连接状态。" : signedIn ?
                "已检测到 Codex 的 ChatGPT 登录。\n能否生图取决于当前账号权限。" :
                !found[1] ? "请安装 Codex CLI，确保 PATH 中存在 codex.exe 或通过 CODEX_BIN 指定完整路径。" :
                subError ? "未能确认 Codex 登录状态，请检查客户端后刷新。" :
                "通过官方 Codex 的设备码登录。\n请在浏览器完成授权。";
            keyButton.Enabled = secret.Enabled = statusKnown && !fromEnv;
            keyButton.Text = storedKey ? "替换密钥" : "保存密钥";
            storageInfo.Text = !statusKnown ? "请先检查 CLI 状态。" : fromEnv ?
                "GPT_IMAGE_HUB_API_KEY 优先于本机保存的密钥。\n当前进程无法替换已保存的密钥。" :
                storedKey ? "已保存项目密钥。只有替换时才需要输入新密钥。" : "输入 OpenAI 项目密钥。API 按实际用量单独计费。";
            for (int i=0;i<found.Length;i++)
            {
                appStates[i].Text = found[i] ? "已检测到" : "未发现命令";
                appStates[i].ForeColor = found[i] ? Ink.Good : Ink.Muted;
            }
            install.Enabled = statusKnown && engine && !managed && !registered;
            install.Text = registered ? "已安装" : managed ? "由技能库管理" : "安装共享 Skill";
            skillInfo.Text = registered ? "已找到 ~/.agents/skills/gpt-image-hub 中的技能包。\n具体可用性以每个客户端的加载结果为准。" :
                managed ? "本机技能库受统一管理。请先导出技能包，再按登记流程接入。\n此处不会改动现有技能目录。" :
                "安装到 ~/.agents/skills/gpt-image-hub，供兼容客户端共享。\n不会覆盖现有技能或自动重启客户端。";
        }

        async Task ReadStatus()
        {
            bool[] found = await Task.Run(() => commands.Select(Hub.Found).ToArray());
            Json data = new Json();
            statusKnown = false;
            try {
                data = await Hub.Call("status", null, true);
                string source = Hub.Field(data,"keySource");
                statusKnown = new [] { "subscription", "apiKey", "skill", "engine", "storedKey", "statusError" }
                    .All(field => data.ContainsKey(field) && data[field] is bool) &&
                    (source == "credential" || source == "environment" || source == "none");
                if (!statusKnown) throw new Hub.Failure("此 CLI 版本未提供完整的状态信息。");
            }
            finally { DisplayStatus(data,found,Hub.Managed); }
        }

        Task RefreshAll()
        {
            return Guard("正在检查本机 CLI 和账号…", async delegate {
                await ReadStatus();
                if (!engine) SetNote("缺少配套的 gpt-image.exe，请检查安装目录。", Ink.Error);
                else if (page == 0) DescribeRoute();
                else SetNote("已更新本机状态，没有发送生图请求。", Ink.Good);
            });
        }

        void PickImages(object o, EventArgs e)
        {
            if (references.Length > 0) {
                references = new string[0];
                selectImages.Text = "＋ 参考图";
                SetNote("已取消本次引用，原文件未改动。", Ink.Muted);
                return;
            }
            using (var dlg = new OpenFileDialog { Filter="图片|*.png;*.jpg;*.jpeg;*.webp", CheckFileExists=true, Multiselect=true, RestoreDirectory=true, Title="选择最多 5 张参考图" })
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                if (!dlg.FileNames.All(Hub.IsLocal)) { SetNote("请选择本机参考图。", Ink.Error); return; }
                if (dlg.FileNames.Length > 5) { SetNote("最多选择 5 张参考图。", Ink.Error); return; }
                references = dlg.FileNames;
                selectImages.Text = "移除参考图 (" + references.Length + ")";
                SetNote("已选参考图。确认生成后将一并发送给 OpenAI。", Ink.Muted);
            }
        }

        void Browse(object o, EventArgs e)
        {
            string ext = formats[format.SelectedIndex];
            using (var dlg = new SaveFileDialog { FileName = Path.GetFileName(output.Box.Text),
                InitialDirectory = Path.GetDirectoryName(output.Box.Text), DefaultExt = ext, AddExtension = true,
                OverwritePrompt = false, CheckPathExists = true, RestoreDirectory=true, Filter = format.Text + "|*." + ext })
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                if (!Hub.IsLocal(dlg.FileName)) { SetNote("请选择本机输出目录。", Ink.Error); return; }
                if (!Path.GetExtension(dlg.FileName).Equals("." + ext, StringComparison.OrdinalIgnoreCase)) {
                    SetNote("输出文件扩展名应为 ." + ext, Ink.Error); return;
                }
                if (File.Exists(dlg.FileName)) { SetNote("同名文件已存在，请选择新文件名。", Ink.Error); return; }
                output.Box.Text = dlg.FileName;
                output.Box.Select(output.Box.TextLength, 0);
                output.Box.ScrollToCaret();
            }
        }

        Json BuildJob()
        {
            var job = new Json { { "mode", routes[mode.SelectedIndex] }, { "prompt", brief.Box.Text }, { "out", output.Box.Text } };
            if (references.Length > 0) job.Add("images", references);
            if (model.SelectedIndex > 0) job.Add("model", variants[model.SelectedIndex]);
            if (quality.SelectedIndex > 0) job.Add("quality", qualities[quality.SelectedIndex]);
            if (background.SelectedIndex > 0) job.Add("background", backgrounds[background.SelectedIndex]);
            if (size.SelectedIndex > 0) job.Add("size", size.Text.Replace('×','x'));
            else if (format.SelectedIndex != 1 && ratio.SelectedIndex > 0) job.Add("aspectRatio", ratio.Text);
            if (format.SelectedIndex == 1) {
                job.Add("frame_count", Int32.Parse(frames.Text));
                job.Add("frame_duration_ms", Int32.Parse(delay.Text));
            }
            return job;
        }

        async void Generate(object o, EventArgs e)
        {
            if (!statusKnown || !engine) { SetNote("请检查配套 CLI 和图像组件，在账号页刷新状态。", Ink.Error); return; }
            if (String.IsNullOrWhiteSpace(brief.Box.Text)) {
                SetNote("请先描述想生成的画面。", Ink.Error); brief.Box.Focus(); return;
            }
            if (!Hub.IsLocal(output.Box.Text)) { SetNote("请选择本机输出目录。", Ink.Error); return; }
            if (File.Exists(output.Box.Text)) { SetNote("同名文件已存在，请先另存为新文件。", Ink.Error); return; }
            await Guard("正在预检，尚未提交…", async delegate {
                long total = 0;
                foreach (string name in references)
                {
                    var image = new FileInfo(name);
                    if (!image.Exists) throw new Hub.Failure("找不到参考图，请重新选择。");
                    long bytes = image.Length;
                    total += bytes;
                    if (bytes == 0 || bytes > 12 * 1024 * 1024 || total > 24 * 1024 * 1024)
                        throw new Hub.Failure("参考图不能为空。单张上限 12 MiB，总计上限 24 MiB。");
                }
                Json job = BuildJob();
                string input = new JavaScriptSerializer().Serialize(job);
                Json plan = await Hub.Call("plan --stdin", input, true);
                if (!Hub.PlanMatches(plan, job, formats[format.SelectedIndex], references.Length))
                    throw new Hub.Failure("预检结果和请求不一致，未提交。");
                bool paid = Hub.Flag(plan,"paid");
                string modelName = Hub.Field(plan,"model");
                if (paid && (!variants.Skip(1).Contains(modelName) || (job.ContainsKey("model") && (string)job["model"] != modelName)))
                    throw new Hub.Failure("预检返回的付费模型与预期不符，未提交。");
                if (paid && !hasKey) throw new Hub.Failure("此请求需要 API Key。请先在账号页配置密钥。");
                if (!paid && !signedIn) throw new Hub.Failure("请在账号页登录 Codex 或刷新连接状态。");
                string info = paid ? "OpenAI API 将单独计费，金额按实际用量计算。\n模型  " + modelName :
                    "本次使用 ChatGPT 订阅额度，不会切换到付费 API。";
                info += "\n输出  " + format.Text + (size.SelectedIndex > 0 ? "   " + size.Text : "") + "\n" + output.Box.Text;
                if (quality.SelectedIndex > 0) info += "\n画质  " + quality.Text;
                if (format.SelectedIndex == 1) info += "\n动画  " + frames.Text + " 帧，每帧 " + delay.Text + " 毫秒";
                if (references.Length > 0) info += "\n将上传以下参考图\n" + String.Join("\n", references.Select(f => Path.GetFileName(f)));
                info += "\n\n只提交一次。生成中请勿重复提交，关闭窗口将最小化。";
                if (!Ask(paid ? "确认使用付费 API" : "确认使用订阅生成", info)) {
                    SetNote("已取消，未提交。", Ink.Muted); return;
                }
                lastOutput = null;
                openFolder.Visible = false;
                notice.Width = S(336);
                SetNote("正在生成，请勿重复提交。", Ink.Muted);
                Json result = await Hub.Call(paid ? "generate --stdin --allow-api" : "generate --stdin", input, true);
                string file = Hub.Field(result,"path");
                if (!Hub.PlanAgrees(result, Hub.Field(plan,"route"), Hub.Field(plan,"format")) ||
                    !Path.IsPathRooted(file) || !File.Exists(file))
                    throw new Hub.Failure("未能核实输出文件。请先检查保存目录，切勿重复提交。");
                lastOutput = file;
                output.Box.Text = Path.Combine(Path.GetDirectoryName(file), Path.GetFileName(NewName(formats[format.SelectedIndex])));
                notice.Width = S(238);
                openFolder.Visible = true;
                string dimensions = Hub.Field(result,"width") + " × " + Hub.Field(result,"height");
                if (Hub.Flag(result, "satisfied")) SetNote("已保存  " + dimensions + "\n" + Path.GetFileName(file), Ink.Good);
                else SetNote("已保存  " + dimensions + "\n未确认  " + Unconfirmed(result), Ink.Error);
            });
        }

        static string Unconfirmed(Json result)
        {
            var labels = new Dictionary<string,string> {
                {"size","尺寸"},{"aspectRatio","比例"},{"background","背景"},{"timing","帧数或时长"},
                {"model","模型"},{"quality","画质"},{"complexity","复杂度"}
            };
            object issues;
            if (result.TryGetValue("unconfirmed",out issues) && issues is System.Collections.IEnumerable) {
                var known = ((System.Collections.IEnumerable)issues).OfType<string>().Where(labels.ContainsKey).Select(k => labels[k]);
                string text = String.Join("、", known);
                if (text.Length > 0) return text;
            }
            return "部分参数";
        }

        void ShowFolder(object o, EventArgs e)
        {
#if !OFFLINE
            try {
                if (File.Exists(lastOutput)) Process.Start(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe"),
                    "/select,\"" + lastOutput + "\"");
                else SetNote("找不到已生成的文件。", Ink.Error);
            }
            catch (Exception) { SetNote("无法打开目录，请核对输出路径。", Ink.Error); }
#endif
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
                SetNote(storedKey ? "已保存密钥。实际生图权限以 OpenAI 响应为准。" : "未确认本机密钥，未发起生图。", storedKey ? Ink.Good : Ink.Error);
            });
        }

        async void Install(object o, EventArgs e)
        {
            if (Hub.Managed || registered) return;
            string message = "将为当前 Windows 用户安装 GPT-Image Hub 技能包和两个命令行组件。\n\n" +
                Path.Combine(Hub.Shared,"gpt-image-hub") + "\n\nOpenCode、Codex、Qwen Code 和其他支持共享目录的客户端都可以发现它。已有同名目录不会被覆盖。";
            if (!Ask("安装到共享技能目录", message)) return;
            await Guard("正在安装共享技能…", async delegate {
                await Hub.Call("skill install --target shared", null, false);
                await ReadStatus();
                SetNote(registered ? "已在磁盘找到技能，客户端加载状态需单独确认。" : "尚未找到完整的技能包。", registered ? Ink.Good : Ink.Error);
            });
        }

        async void Export(object o, EventArgs e)
        {
            using (var dlg = new FolderBrowserDialog { Description = "选择导出目录，将在其中创建 gpt-image-hub 文件夹。" })
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                string folder = dlg.SelectedPath;
                if (!Hub.IsLocal(folder)) { SetNote("请选择本机导出目录。", Ink.Error); return; }
                await Guard("正在导出技能包…", async delegate {
                    await Hub.Call("skill export --dir " + Hub.QuoteDirectory(folder), null, false);
                    SetNote("已导出到 " + Path.Combine(folder, "gpt-image-hub"), Ink.Good);
                });
            }
        }

#if OFFLINE
        protected override bool ShowWithoutActivation { get { return true; } }

        internal void RunChecks(string dir)
        {
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            Location = new Point(-32000, -32000);
            Opacity = 0;
            Show();
            if (!Hub.IsLocal(Environment.SystemDirectory) || Hub.IsLocal(@"\\example\share") || Hub.IsLocal("folder"))
                throw new Exception("Path detection");
            if (!Hub.PlanAgrees(new Json {{"route","subscription"},{"paid",false},{"format","gif"}},"auto","gif") ||
                Hub.PlanAgrees(new Json {{"route","api"},{"paid",false},{"format","png"}},"auto","png") ||
                Hub.PlanAgrees(new Json {{"route","api"},{"paid",true},{"format","png"}},"subscription","png") ||
                Hub.PlanAgrees(new Json {{"route","subscription"},{"paid",false},{"format","gif"}},"auto","png") ||
                Hub.PlanAgrees(new Json {{"route","subscription"},{"format","gif"}},"subscription","gif"))
                throw new Exception("Plan guard failed");
            if (Hub.QuoteDirectory("D:\\") != "\"D:\\\\\"") throw new Exception("Export quoting failed");
            var partial = new JavaScriptSerializer().Deserialize<Json>("{\"unconfirmed\":[\"size\",\"timing\",\"model\"]}");
            if (Unconfirmed(partial) != "尺寸、帧数或时长、模型") throw new Exception("Result issue labels");
            statusKnown = true;
            Json status = new Json {{"subscription",true},{"statusError",false},{"engine",true},{"apiKey",false},{"storedKey",false},{"keySource","none"},{"skill",false}};
            DisplayStatus(status, new [] {true,true,false,true},false);
            output.Box.Text = @"D:\Artwork\paper-boat.png";
            brief.Box.Text = "一只橙色折纸帆船，船头有一面小小的蓝旗，漂在薄荷绿的湖面上。午后阳光，留出干净的天空。";
            ratio.SelectedIndex = 2;
            Switch(0);
            Snap(dir, "create");
            if (BuildJob().ContainsKey("model") || Hub.Field(BuildJob(),"aspectRatio") != "16:9") throw new Exception("Invalid default");
            mode.SelectedIndex = 1;
            format.SelectedIndex = 1;
            frames.SelectedIndex = 3;
            delay.SelectedIndex = 5;
            size.SelectedIndex = 1;
            model.SelectedIndex = 1;
            background.SelectedIndex = 1;
            Json gif = BuildJob();
            if (Hub.Field(gif,"frame_count")!="5" || Hub.Field(gif,"frame_duration_ms")!="120" ||
                Hub.Field(gif,"size")!="512x512" || !output.Box.Text.EndsWith(".gif") || gif.ContainsKey("aspectRatio"))
                throw new Exception("GIF request mismatch");
            Json expectedPlan = new Json {
                {"route","api"},{"paid",true},{"format","gif"},{"model","gpt-image-2.6-flare"},
                {"size","512x512"},{"aspectRatio",null},{"frameCount",5},{"frameDurationMs",120},
                {"quality",null},{"background","transparent"},{"references",0}
            };
            if (!Hub.PlanMatches(expectedPlan,gif,"gif",0) || Hub.PlanMatches(expectedPlan,gif,"gif",1))
                throw new Exception("Plan options mismatch");
            expectedPlan["frameDurationMs"] = 200;
            if (Hub.PlanMatches(expectedPlan,gif,"gif",0)) throw new Exception("Unverified GIF timing");
            Snap(dir,"gif");
            mode.SelectedIndex = 2;
            format.SelectedIndex = 3;
            size.SelectedIndex = 6;
            model.SelectedIndex = 2;
            quality.SelectedIndex = 3;
            Json jpg = BuildJob();
            if (Hub.Field(jpg,"size")!="3840x2160" || Hub.Field(jpg,"quality")!="high" || jpg.ContainsKey("background") ||
                jpg.ContainsKey("frame_count") || jpg.ContainsKey("aspectRatio")) throw new Exception("Still request mismatch");
            Snap(dir,"api");
            mode.SelectedIndex = 0;
            Json plain = BuildJob();
            if (plain.ContainsKey("quality") || plain.ContainsKey("size") || plain.ContainsKey("model") ||
                !output.Box.Text.EndsWith(".png")) throw new Exception("Stale controls");
            Switch(1);
            Snap(dir,"account");
            Switch(2);
            Snap(dir,"agents");
            DisplayStatus(status,new [] {true,true,false,true},true);
            if (install.Enabled) throw new Exception("Managed skill guard");
            status["keySource"]="environment";
            DisplayStatus(status,new [] {true,true,false,true},true);
            if (keyButton.Enabled || secret.Enabled) throw new Exception("Environment guard");
            status["subscription"]=false;
            status["keySource"]="none";
            DisplayStatus(status,new [] {true,false,false,true},true);
            if (login.Enabled) throw new Exception("Unexpected login availability");
            Switch(1);
            secret.Box.Text="fake fixture";
            Switch(2);
            if (secret.Box.CanUndo || secret.Box.TextLength>0) throw new Exception("Key retained");
            Snap(dir,"managed");
            Switch(1);
            Snap(dir,"missing");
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
        const string Fixture = "𠮷 颜色\n" + "D:\\Images\\样张.png";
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
