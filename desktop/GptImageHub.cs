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

[assembly: System.Reflection.AssemblyTitle("GPT-Image Hub")]
[assembly: System.Reflection.AssemblyProduct("GPT-Image Hub")]
[assembly: System.Reflection.AssemblyVersion("1.2.1.0")]

namespace GptImageHub
{
    static class Program
    {
        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

        internal static bool Reopen;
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
            bool silent=args.Contains("--silent");
            do {
                bool returnToSettings=Reopen;
                Reopen = false;
                Json preferences = null, desktop = null;
                try { desktop = Hub.Call("desktop preferences",null,true).GetAwaiter().GetResult(); }
                catch (Exception) { /* A legacy CLI can still supply the display language. */ }
                try { preferences = Hub.Call("settings",null,true).GetAwaiter().GetResult(); }
                catch (Exception) { /* Keep deployment and login accessible if the CLI is missing. */ }
                Ui.Language = Hub.Field(desktop ?? preferences ?? new Json(),"language");
                Ink.Dark = Ink.IsDark(Hub.Field(desktop ?? new Json(),"theme"));
                using (var form = new HubForm(0,preferences,desktop,silent,returnToSettings)) Application.Run(form);
                silent=false;
            } while (Reopen);
            return 0;
#endif
        }
    }

    // Only display text is localized. Command names, IDs, paths and JSON stay unchanged.
    static class Ui
    {
        internal static string Language = "system";
        internal static bool Chinese
        {
            get { return Language == "zh" || (Language != "en" && CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh"); }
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
                case "qwen": return T("千问 Qwen Code","Qwen Code");
                case "trae-cn": return T("TRAE 国内版","TRAE China");
                default: return Hub.Field(target,"name");
            }
        }

        // Current CLIs send reasonCode. Earlier previews sent only the Chinese description.
        internal static readonly Dictionary<string,string[]> Reasons = new Dictionary<string,string[]> {
            {"import",new [] {"需导出后按客户端要求导入","Export the skill and import it in the app."}},
            {"disabled",new [] {"已关闭","Disabled"}},
            {"enabled",new [] {"已启用","Enabled"}},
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
#if OFFLINE
        internal static Func<string,string,Json> Fixture;
#endif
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

        internal static bool Enabled(Json target)
        {
            return target.ContainsKey("enabled") ? Flag(target,"enabled") : Flag(target,"installed");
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
            if (command.StartsWith("desktop ", StringComparison.Ordinal)) return new Failure(Ui.T("未能确认桌面设置，请检查启动项和配套 CLI，再重试。","Could not confirm desktop settings. Check startup permissions and the companion CLI, then retry."));
            if (command == "agents deploy --stdin") return new Failure(Ui.T("部署结果未知，请重新扫描，确认当前安装状态。","Could not verify installation. Scan again to check."));
            if (command.StartsWith("settings",StringComparison.Ordinal)) return new Failure(Ui.T("无法确认偏好设置，请检查额度限制和本机设置文件。","Could not verify preferences. Check your limits and the local settings file."));
            if (command.StartsWith("agents update",StringComparison.Ordinal)) return new Failure(Ui.T("更新未确认，请检查网络、版本或下载文件校验。","Update unconfirmed. Check connectivity, release availability and file integrity."));
            if (command.StartsWith("agents ",StringComparison.Ordinal)) return new Failure(Ui.T("更改未确认，请重新扫描。已修改的文件会受到保护。","Change unconfirmed. Scan again. Local edits are protected."));
            if (command == "tasks" || command == "batch --stdin") return new Failure(Ui.T("任务状态未确认，请刷新。","Task status unconfirmed. Refresh to check."));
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
#if OFFLINE
            if (Fixture!=null) return Task.FromResult(Fixture(command,input));
#endif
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
                    // Bound the wait without killing an update or an active agent.
                    int timeout=command.StartsWith("agents update --apply",StringComparison.Ordinal) ? 300000 :
                        command.StartsWith("agents update",StringComparison.Ordinal) ? 120000 : 60000;
                    if (!child.WaitForExit(timeout))
                        throw new Failure(Ui.T("等待超时。请刷新核对状态，勿重复操作。","Timed out. Refresh status before trying again."));
                    Task.WaitAll(stdout, stderr);
#if OFFLINE
                    if (child.ExitCode != 0) throw new InvalidOperationException("UTF-8 pipe fixture exited " + child.ExitCode);
#else
                    if (child.ExitCode != 0) throw Classify(command);
#endif
                    if (!requireJson) return new Json();
                    Json result = new JavaScriptSerializer { MaxJsonLength = 4194304 }.Deserialize<Json>(stdout.Result);
                    if (result == null) throw new Failure(Ui.T("没有收到有效回执，操作结果尚未确认。","No valid response. The result is unconfirmed."));
                    return result;
                }
            });
        }
    }

    static class Ink
    {
        internal static bool Dark;
        internal static bool IsDark(string theme)
        {
            if (theme == "dark" || theme == "light") return theme=="dark";
            try {
                object value=Microsoft.Win32.Registry.GetValue(
                    @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize","AppsUseLightTheme",1);
                return value is int && (int)value==0;
            }
            catch (Exception) { return false; }
        }

        public static Color Surface { get { return Dark ? Color.FromArgb(27, 32, 43) : Color.White; } }
        public static Color Navy { get { return Dark ? Color.FromArgb(17, 22, 33) : Color.FromArgb(20, 32, 55); } }
        public static Color Body { get { return Dark ? Color.FromArgb(239, 243, 252) : Color.FromArgb(28, 43, 70); } }
        public static Color Muted { get { return Dark ? Color.FromArgb(180, 192, 211) : Color.FromArgb(85, 100, 126); } }
        public static readonly Color Pale = Color.FromArgb(172, 191, 218);
        public static Color Line { get { return Dark ? Color.FromArgb(65, 77, 100) : Color.FromArgb(215, 222, 233); } }
        public static Color Fog { get { return Dark ? Color.FromArgb(40, 48, 64) : Color.FromArgb(244, 247, 251); } }
        public static Color Tint { get { return Dark ? Color.FromArgb(38, 57, 90) : Color.FromArgb(232, 240, 255); } }
        public static Color Accent { get { return Dark ? Color.FromArgb(132, 178, 255) : Primary; } }
        public static readonly Color Primary = Color.FromArgb(44, 94, 225);
        public static Color Good { get { return Dark ? Color.FromArgb(103, 221, 186) : Color.FromArgb(0, 116, 90); } }
        public static Color Error { get { return Dark ? Color.FromArgb(255, 150, 132) : Color.FromArgb(169, 62, 38); } }
        internal static Color[] Palette { get { return new [] { Surface, Navy, Body, Muted, Line, Fog, Tint, Accent, Good, Error }; } }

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
            Color fill = Primary ? Ink.Primary : Ink.Surface;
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
                    else if (NavIcon == 3)
                    {
                        e.Graphics.DrawLines(pen, new [] {new Point(1,7),new Point(8,1),new Point(15,7),new Point(15,15),new Point(10,15),new Point(10,10),new Point(6,10),new Point(6,15),new Point(1,15),new Point(1,7)});
                    }
                    else if (NavIcon == 4)
                    {
                        e.Graphics.DrawRectangle(pen,1,2,14,12);
                        e.Graphics.DrawEllipse(pen,9,4,3,3);
                        e.Graphics.DrawLines(pen,new [] {new Point(2,12),new Point(6,8),new Point(12,14)});
                    }
                    else if (NavIcon == 5)
                    {
                        for (int j=0;j<3;j++) {
                            int x = j == 1 ? 11 : 5, y=3+j*5;
                            e.Graphics.DrawLine(pen,1,y,x-2,y);
                            e.Graphics.DrawEllipse(pen,x-2,y-2,4,4);
                            e.Graphics.DrawLine(pen,x+2,y,15,y);
                        }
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

    // Keep native check box focus, screen reader state and keyboard handling.
    sealed class Toggle : CheckBox
    {
        internal Toggle()
        {
            Cursor=Cursors.Hand;
            SetStyle(ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g=e.Graphics;
            g.SmoothingMode=SmoothingMode.AntiAlias;
            int height=(int)(Height*.65), width=height*2-2, margin=Math.Max(2,height/7);
            var track=new Rectangle((Width-width)/2,(Height-height)/2,width,height);
            var fill=!Enabled ? Ink.Line : Checked ? Ink.Primary : Color.FromArgb(111,126,149);
            using (var path=Ink.Round(track,height/2))
            using (var brush=new SolidBrush(fill)) g.FillPath(brush,path);
            int size=height-2*margin;
            g.FillEllipse(Brushes.White, Checked ? track.Right-margin-size : track.X+margin,track.Y+margin,size,size);
            if (Focused && ShowFocusCues) ControlPaint.DrawFocusRectangle(g, ClientRectangle, Ink.Body, BackColor);
        }
    }

    sealed class Entry : Panel
    {
        public TextBox Box;
        readonly int edge;
        public Entry(int pad)
        {
            edge = pad;
            BackColor = Ink.Surface;
            Box = new TextBox { BorderStyle = BorderStyle.None, BackColor=Ink.Surface, ForeColor=Ink.Body };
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
        static readonly string AppVersion=typeof(HubForm).Assembly.GetName().Version.ToString(3);
        readonly float scale;
        readonly Panel side;
        Panel targets, track, bar;
        readonly Panel[] pages = new Panel[6];
        readonly ActionButton[] tabs = new ActionButton[6];
        readonly Dictionary<int, Font> fonts = new Dictionary<int, Font>();
        readonly Dictionary<string, CheckBox> boxes = new Dictionary<string, CheckBox>();
        readonly ToolTip help = new ToolTip { AutoPopDelay=15000, InitialDelay=300 };
        readonly Label[] windows = new Label[2], percents = new Label[2], resets = new Label[2];
        readonly Label[] totals = new Label[4];
        Label subInfo, apiInfo, accountHint, storageInfo, notice, summary, guidance;
        Label plan, remainingTitle, resetTitle, imageRemaining, imageReset, usageHint, stamp;
        Entry secret, search;
        Label noResults;
        ActionButton showCatalog;
        bool allAgents;
        ActionButton login, keyButton, install;
        Json[] agents = new Json[0];
        bool signedIn, storedKey, fromEnv, statusKnown, busy, quotaRead, scanned, readingStatus, engineReady;
        const int Home = 3, Defaults = 4, Settings = 5, Usage = 2;
        readonly string[] modes = { "subscription", "auto", "api" };
        readonly string[] languages = { "system", "en", "zh" };
        readonly string[] themes = { "system", "light", "dark" };
        readonly string[] models = { "gpt-image-2.6-sunburst","gpt-image-2.6-flare","gpt-image-2.5-sunburst","gpt-image-2.5-flare","gpt-image-2" };
        readonly Dictionary<string,NumericUpDown> numbers = new Dictionary<string,NumericUpDown>();
        ComboBox language, theme, route, model;
        Toggle autoStart, silentStart, autoUpdate;
        Label silentLabel;
        NotifyIcon tray;
        bool startHidden, updating;
        DateTime nextUpdate=DateTime.MinValue;
        Label accountLine, homeAgents, homeLeft, homeTime, homeMode, homeCount, homeAdvice, healthLine, versionLine;
        Label extra, estimate, byAgent, queueStatus, capHint;
        ActionButton fix, remove, applyUpdate, checkUpdate, saveDesktop, saveDefaults;
        Panel queue, taskRows;
        Json preferences, desktop, lastQuota = new Json();
        readonly Timer clock = new Timer {Interval=30000};
        int page;
        bool showingTasks;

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

        [DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

        internal HubForm(float previewScale = 0, Json initial = null, Json options = null, bool silent = false, bool settings = false)
        {
            AutoScaleMode = AutoScaleMode.None;
            using (Graphics g = CreateGraphics()) scale = previewScale > 0 ? previewScale : g.DpiX / 96f;
            startHidden=silent;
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
            BackColor = Ink.Surface;
            ForeColor = Ink.Body;
            Font = Face(13, false);
            DoubleBuffered = true;
            side = Place(this, new Panel { BackColor = Ink.Navy }, 0, 0, 154, 558);
            side.Paint += delegate(object o, PaintEventArgs e) { Ink.Mark(e.Graphics,S(18),S(24),S(35)); };
            Copy(side, "GPT-Image", 57, 20, 96, 26, 15, Color.White, true);
            Copy(side, "H U B", 58, 43, 80, 18, 11, Ink.Pale, true);
            string[] nav = { Ui.T("Agent 管理","Agents"), Ui.T("账号连接","Accounts"), Ui.T("任务与用量","Activity"),
                Ui.T("首页","Overview"), Ui.T("生图设置","Defaults"), Ui.T("设置","Settings") };
            int[] order = { Home,0,1,Defaults,Usage,Settings };
            for (int i=0; i<order.Length; i++)
            {
                int n = order[i];
                tabs[n] = ButtonFor(side, nav[n], 11, 84+i*47, 132, 41, false, delegate { Switch(n); });
                tabs[n].NavIcon = n;
                pages[n] = Place(this, new Panel { BackColor = Ink.Surface, Visible = false }, 178, 18, PageWidth, 455);
            }
            Copy(side, "v"+AppVersion, 18, 382, 121, 19, 12, Ink.Pale, false);
            Place(side, new Panel { BackColor = Color.FromArgb(56, 72, 100) }, 18, 417, 118, 1);
            Copy(side, "ChatGPT", 16, 434, 116, 22, 13, Color.White, true);
            subInfo = Copy(side, Ui.T("正在检查","Checking…"), 16, 455, 126, 20, 12, Ink.Pale, false);
            Copy(side, "OpenAI API", 16, 488, 116, 22, 13, Color.White, true);
            apiInfo = Copy(side, Ui.T("正在检查","Checking…"), 16, 509, 126, 20, 12, Ink.Pale, false);
            BuildAgents(pages[0]);
            BuildAccounts(pages[1]);
            BuildQuota(pages[Usage]);
            BuildQueue(pages[Usage]);
            BuildHome(pages[Home]);
            BuildDefaults(pages[Defaults]);
            BuildSettings(pages[Settings]);
            DisplaySettings(initial);
            DisplayDesktop(options);
            clock.Tick += delegate { UpdateHome(); };
            Place(this, new Panel { BackColor = Ink.Line }, 178, 478, PageWidth, 1);
            notice = Copy(this, "", 178, 489, PageWidth, 54, 12, Ink.Muted, false);
            install = ButtonFor(this, Ui.T("安装所选","Install"), 512, 496, 148, 41, true, Deploy);
            install.Enabled = false;
            Switch(settings ? Settings : Home);
            ResumeLayout();
#if !OFFLINE
            ApplyTitleTheme();
            clock.Tick += delegate { CheckAutomaticUpdate(); };
            clock.Start();
            Shown += async delegate {
                await RefreshHome();
                CheckAutomaticUpdate();
            };
            if (startHidden)
            {
                var menu=new ContextMenu();
                menu.MenuItems.Add(Ui.T("打开 GPT-Image Hub","Open GPT-Image Hub"),delegate { RestoreFromTray(); });
                menu.MenuItems.Add(Ui.T("退出","Quit"),delegate { Close(); });
                tray=new NotifyIcon {Icon=Icon,Text=Text,ContextMenu=menu,Visible=true};
                tray.MouseClick+=delegate(object sender,MouseEventArgs e) {
                    if (e.Button==MouseButtons.Left) RestoreFromTray();
                };
                BeginInvoke((Action)CheckAutomaticUpdate);
            }
#endif
            FormClosing += delegate(object o, FormClosingEventArgs e) {
                if (busy && e.CloseReason == CloseReason.UserClosing)
                {
                    e.Cancel = true;
                    WindowState = FormWindowState.Minimized;
                }
            };
        }

        // A silent launch must not create a visible window before reaching the tray.
        protected override void SetVisibleCore(bool value)
        {
            if (startHidden && value) return;
            base.SetVisibleCore(value);
        }

        void RestoreFromTray()
        {
            startHidden=false;
            if (tray!=null) tray.Visible=false;
            WindowState=FormWindowState.Normal;
            Show();
#if !OFFLINE
            Activate();
#endif
        }

        void ApplyTitleTheme()
        {
            int dark=Ink.Dark ? 1 : 0;
            // Older Windows versions use the previous immersive-title attribute.
            if (DwmSetWindowAttribute(Handle,20,ref dark,sizeof(int))!=0)
                DwmSetWindowAttribute(Handle,19,ref dark,sizeof(int));
        }

        protected override void WndProc(ref Message message)
        {
            base.WndProc(ref message);
            if (message.Msg==0x001A && desktop!=null && Hub.Field(desktop,"theme")=="system")
                ApplyTheme(Ink.IsDark("system"));
        }

        void ApplyTheme(bool dark)
        {
            if (Ink.Dark==dark) return;
            var old=Ink.Palette;
            Ink.Dark=dark;
            Recolor(this,old,Ink.Palette);
            ApplyTitleTheme();
            Invalidate(true);
        }

        void Recolor(Control host,Color[] previous,Color[] next)
        {
            int bg=Array.IndexOf(previous,host.BackColor);
            int fg=Array.IndexOf(previous,host.ForeColor);
            if (bg>=0) host.BackColor=next[bg];
            if (fg>=0 && host.Parent!=side) host.ForeColor=next[fg];
            foreach (Control item in host.Controls) Recolor(item,previous,next);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                if (tray!=null)
                {
                    tray.Visible=false;
                    tray.ContextMenu.Dispose();
                    tray.Dispose();
                    tray=null;
                }
                if (Icon != null) Icon.Dispose();
                clock.Dispose();
                help.Dispose();
                foreach (var f in fonts.Values) f.Dispose();
            }
            base.Dispose(disposing);
        }

        void BuildHome(Panel p)
        {
            Copy(p,Ui.T("首页","Overview"),0,0,337,38,23,Ink.Body,true);
            ButtonFor(p,Ui.T("刷新","Refresh"),375,1,107,35,false,async delegate { await RefreshHome(); });
            accountLine = Copy(p,Ui.T("正在检查 ChatGPT 连接…","Checking ChatGPT…"),0,39,PageWidth,26,13,Ink.Muted,false);
            var hero = Place(p,new Panel {BackColor=Ink.Tint},0,78,PageWidth,116);
            homeLeft = Copy(hero,Absent,16,13,375,37,22,Ink.Body,true);
            homeTime = Copy(hero,"",16,53,448,23,13,Ink.Body,false);
            homeAdvice = Copy(hero,"",16,79,446,24,12,Ink.Muted,false);
            ButtonFor(hero,Ui.T("详情","Usage"),390,14,76,34,false,delegate { Switch(Usage); });
            Caption(p,Ui.T("已部署的 Agent","Installed agents"),0,212,246);
            homeAgents = Copy(p,Absent,0,237,340,27,14,Ink.Muted,false);
            ButtonFor(p,Ui.T("管理 Agent","Manage"),350,220,132,36,false,delegate { Switch(0); });
            Rule(p,278);
            Caption(p,Ui.T("生图偏好","Image defaults"),0,292,250);
            homeMode = Copy(p,Absent,0,318,340,27,14,Ink.Muted,false);
            ButtonFor(p,Ui.T("调整偏好","Edit defaults"),350,300,132,36,false,delegate { Switch(Defaults); });
            Rule(p,361);
            homeCount = Copy(p,Absent,0,376,340,29,15,Ink.Body,true);
            Copy(p,Ui.T("在 Agent 里描述你想要的图片。关闭本窗口也能使用。","Ask your agent for an image. You can close this window."),0,411,PageWidth,32,13,Ink.Muted,false);
            ButtonFor(p,Ui.T("任务队列","Tasks"),350,372,132,36,false,delegate { Switch(Usage,true); });
        }

        void UpdateHome()
        {
            accountLine.Text = "ChatGPT  ·  " + subInfo.Text + (plan.Text==Absent ? "" : "  ·  "+plan.Text);
            homeAgents.Text = scanned ? Ui.Format("本机检测到 {0} 个，已安装 {1} 个","{1} installed · {0} detected on this PC",
                agents.Count(a=>Hub.Flag(a,"detected")),agents.Count(a=>Hub.Flag(a,"detected") && Hub.Flag(a,"installed"))) : Absent;
            homeMode.Text = preferences == null ? Absent : Ui.Format("{0}  ·  最多 {1} 路并发","{0}  ·  Up to {1} concurrent",
                route.Items[Array.IndexOf(modes,Hub.Field(preferences,"mode"))],Hub.Field(preferences,"concurrency"));
            homeCount.Text = Ui.Format("今天已保存 {0} 张图片","Saved today  ·  {0}", totals[0].Text);
            Json image = Hub.Object(lastQuota,"image");
            Json codex = Hub.Object(lastQuota,"codex");
            var periods = new [] {Hub.Object(codex,"primary"),Hub.Object(codex,"secondary")};
            bool dedicated = Hub.Flag(image,"available");
            var active = dedicated ? image : Hub.Flag(lastQuota,"rateLimitsAvailable") ?
                periods.Where(w=>Measure(w,"remainingPercent") <= 100).OrderBy(w=>Measure(w,"remainingPercent")).FirstOrDefault() : null;
            homeLeft.Text = dedicated ? remainingTitle.Text + "   " + imageRemaining.Text :
                active==null ? Ui.T("暂无可用额度数据","Usage unavailable") :
                Ui.T("共享剩余   ","Shared quota left   ")+Percent(active);
            homeTime.Text = active==null ? Ui.T("登录 ChatGPT 后刷新，可查看可用的额度。","Sign in to ChatGPT and refresh to see your allowance.") :
                Ui.Format("重置时间  {0}","Reset  {0}",Reset(active));
            if (active!=null && Reset(active)!=Absent)
            {
                long seconds = Int64.Parse(Hub.Field(active,"resetsAt"),CultureInfo.InvariantCulture);
                var left = DateTimeOffset.FromUnixTimeSeconds(seconds)-DateTimeOffset.Now;
                homeTime.Text += left.TotalSeconds <= 0 ? Ui.T("  ·  请刷新","  ·  Refresh now") :
                    left.TotalDays>=1 ? Ui.Format("  ·  还剩 {0} 天 {1} 小时","  ·  In {0}d {1}h",left.Days,left.Hours) :
                    Ui.Format("  ·  还剩 {0} 小时 {1} 分钟","  ·  In {0}h {1}m",(long)left.TotalHours,left.Minutes);
            }
            bool low = Hub.Flag(lastQuota,"low") || (active!=null && (Measure(active,"remainingPercent")<=10 || Measure(active,"remaining")<=1 ||
                (Measure(active,"limit")>0 && Measure(active,"remaining")<=Measure(active,"limit")/10)));
            homeAdvice.ForeColor = low ? Ink.Error : Ink.Muted;
            homeAdvice.Text = low ? Ui.T("剩余额度较低。批量任务前建议先检查用量。","Low allowance. Check usage before starting a batch.") :
                dedicated ? Ui.T("以上为官方客户端返回的生图额度。","Image allowance reported by your account.") :
                active == null ? Ui.T("可用额度由官方客户端提供。","Availability depends on the official client.") :
                Ui.T("显示剩余比例最低的窗口，无法换算为可生成的图片张数。","Lowest remaining window. Image counts cannot be inferred.");
        }

        Task RefreshHome()
        {
            return Guard(Ui.T("正在读取本机状态和账号额度…","Checking local tools and account usage…"),async delegate {
                await RefreshStatus();
                try { await Scan(new Json[0]); }
                finally { UpdateHome(); }
                // The CLI includes local counters even if a subscription window is unavailable.
                await FetchUsage();
                SetNote(statusKnown ? stamp.Text : Ui.T("无法确认连接状态，请在账号页刷新。","Check Accounts to refresh connection status."),statusKnown ? Ink.Muted : Ink.Error);
            });
        }

        ComboBox Choice(Panel p, string caption, string[] options, int x, int y, int w)
        {
            Caption(p,caption,x,y,w);
            var control = Place(p,new ComboBox { AccessibleName=caption, Font=Face(14,false),
                DrawMode=DrawMode.OwnerDrawFixed,ItemHeight=S(22),
                DropDownStyle=ComboBoxStyle.DropDownList,FlatStyle=FlatStyle.Flat,
                BackColor=Ink.Fog,ForeColor=Ink.Body },x,y+27,w,32);
            control.DrawItem+=delegate(object sender,DrawItemEventArgs e) {
                bool selected=(e.State & DrawItemState.Selected)!=0;
                using (var brush=new SolidBrush(selected ? Ink.Primary : Ink.Fog))
                    e.Graphics.FillRectangle(brush,e.Bounds);
                if (e.Index>=0)
                    TextRenderer.DrawText(e.Graphics,control.Items[e.Index].ToString(),control.Font,e.Bounds,
                        selected ? Color.White : Ink.Body,TextFormatFlags.VerticalCenter|TextFormatFlags.SingleLine|TextFormatFlags.EndEllipsis);
                e.DrawFocusRectangle();
            };
            control.Items.AddRange(options);
            control.SelectedIndex=0;
            return control;
        }

        void CountField(Panel p, string key, string caption, int min, int max, int x, int y, int width)
        {
            Caption(p,caption,x,y,width);
            var number = Place(p,new NumericUpDown {AccessibleName=caption,Font=Face(15,false),
                Minimum=min,Maximum=max,ThousandsSeparator=false,TextAlign=HorizontalAlignment.Left,
                BackColor=Ink.Fog,ForeColor=Ink.Body,BorderStyle=BorderStyle.FixedSingle},x,y+28,width,32);
            numbers.Add(key,number);
        }

        void BuildDefaults(Panel p)
        {
            Copy(p,Ui.T("生图设置","Image defaults"),0,0,287,38,23,Ink.Body,true);
            ButtonFor(p,Ui.T("订阅能力自检","Check capabilities"),310,1,172,35,false,CheckCapabilities);
            Copy(p,Ui.T("默认使用订阅。使用付费 API 时，每次都需要明确授权。","Subscription first. Paid API calls always require explicit approval."),0,40,PageWidth,28,13,Ink.Muted,false);
            route = Choice(p,Ui.T("默认通道","Preferred route"), new [] {Ui.T("仅订阅","Subscription"),Ui.T("智能选择","Auto"),Ui.T("仅 API","API only")},0,83,194);
            model = Choice(p,Ui.T("付费 API 模型","Paid API model"), models,214,83,268);
            CountField(p,"concurrency",Ui.T("并发上限","Concurrency"),1,32,0,158,136);
            CountField(p,"maxRequests",Ui.T("请求上限","Max requests"),1,100000,157,158,147);
            CountField(p,"maxPaid",Ui.T("付费请求上限","Max paid requests"),0,100000,324,158,158);
            Rule(p,236);
            CountField(p,"unitCents",Ui.T("单次付费估价（美分）","Estimate per call (US cents)"),0,100000000,0,252,231);
            CountField(p,"budgetCents",Ui.T("每批预算（美分）","Batch budget (US cents)"),0,100000000,251,252,231);
            Copy(p,Ui.T("付费次数为 0 时禁用付费。预算为 0 时仅检查次数。\n以上限额按预估值控制，实际费用以 OpenAI 账单为准。",
                "Zero paid calls disables paid use. A zero budget uses request limits only.\nBudget checks use estimates. OpenAI reports the actual charge."),0,318,PageWidth,59,12,Ink.Muted,false);
            capHint=Copy(p,"",0,402,320,50,12,Ink.Muted,false);
            foreach (var field in numbers.Values) field.ValueChanged+=delegate { EstimateBudget(); };
            saveDefaults = ButtonFor(p,Ui.T("保存偏好","Save defaults"),334,409,148,39,true,async delegate { await SaveSettings(); });
        }

        void EstimateBudget()
        {
            decimal unit=numbers["unitCents"].Value,budget=numbers["budgetCents"].Value;
            decimal paid=Math.Min(numbers["maxPaid"].Value,numbers["maxRequests"].Value);
            if (budget>0 && unit>0) paid=Math.Min(paid,Decimal.Floor(budget/unit));
            capHint.ForeColor=budget>0 && unit==0 ? Ink.Error : Ink.Muted;
            capHint.Text=budget>0 && unit==0 ? Ui.T("预算检查需要单次付费估价。","Budget checks need a per-call estimate.") :
                paid==0 ? Ui.T("当前限制下无法发起付费请求。","These limits allow no paid requests.") :
                unit==0 ? Ui.T("填写单次估价后可查看预估上限。","Enter a unit price for a batch estimate.") :
                Ui.Format("每批最多 {0} 次付费请求，预估 USD {1:0.00}。",
                    "Up to {0} paid calls per batch\nEstimated USD {1:0.00}",paid,unit*paid/100);
        }

        string CapabilityText(Json info)
        {
            var subscription=Hub.Object(info,"subscription");
            var source=Hub.Object(subscription,"provider");
            var seen=Hub.Object(subscription,"observed");
            string supported=source.ContainsKey("imageGeneration") && source["imageGeneration"] is bool ?
                Hub.Flag(source,"imageGeneration") ? Ui.T("可用","Available") : Ui.T("不可用","Unavailable") : Absent;
            var names=new [] {"png","gif","transparent","4k","model26"};
            var labels=new [] {"PNG",Ui.T("原生 GIF","Native GIF"),Ui.T("透明通道","Transparency"),"3840 × 2160",Ui.T("明确返回 Image 2.6","Reported Image 2.6")};
            var rows=names.Select((name,i)=>labels[i]+"    "+(Measure(seen,name)>0 ?
                Ui.Format("已记录 {0} 次","{0} observed",Hub.Field(seen,name)) : Ui.T("暂无记录","No evidence yet")));
            return Ui.Format("订阅生图    {0}\n\n本机保存的订阅原图\n","Subscription image tool    {0}\n\nLocal subscription receipts\n",supported)+
                String.Join("\n",rows)+Ui.T("\n\n未请求生图。历史记录不保证下次的模型和尺寸。","\n\nNo image was requested. Past results do not guarantee a particular model or size.");
        }

        async void CheckCapabilities(object o,EventArgs e)
        {
            await Guard(Ui.T("正在读取订阅能力…","Checking subscription capabilities…"),async delegate {
                string details=CapabilityText(await Hub.Call("capabilities",null,true));
                MessageBox.Show(this,details,Ui.T("订阅能力","Subscription capabilities"),MessageBoxButtons.OK,MessageBoxIcon.Information);
                SetNote(Ui.T("已读官方客户端状态和本机记录，未发起生图。","Checked the official client and local history. No image was requested."),Ink.Good);
            });
        }

        void DisplaySettings(Json data)
        {
            int r=data == null ? -1 : Array.IndexOf(modes,Hub.Field(data,"mode")),
                m=data==null ? -1 : Array.IndexOf(models,Hub.Field(data,"model"));
            bool valid = r>=0 && m>=0;
            foreach (var pair in numbers)
            {
                decimal? n=data==null ? null : Measure(data,pair.Key);
                if (!n.HasValue || n.Value < pair.Value.Minimum || n.Value > pair.Value.Maximum || Decimal.Truncate(n.Value) != n.Value)
                    valid=false;
                else pair.Value.Value=n.Value;
            }
            route.SelectedIndex=Math.Max(r,0);
            model.SelectedIndex=Math.Max(m,0);
            preferences = valid ? data : null;
            saveDefaults.Enabled=route.Enabled=model.Enabled=valid;
            foreach (var field in numbers.Values) field.Enabled=valid;
            EstimateBudget();
            UpdateHome();
        }

        string PreferenceInput(Json latest)
        {
            if (preferences==null || latest==null) throw new Hub.Failure(Ui.T("请先重新读取设置。","Reload your settings first."));
            var fields = numbers.Keys.Concat(new [] {"mode","model"});
            if (fields.Any(k=>Hub.Field(latest,k)!=Hub.Field(preferences,k)))
                throw new Hub.Failure(Ui.T("设置已被其他窗口修改，请重新读取。","Settings changed in another window. Reload before saving."));
            var next = new Json(latest);
            foreach (var pair in numbers) next[pair.Key]=Decimal.ToInt32(pair.Value.Value);
            if ((int)next["unitCents"]==0 && (int)next["budgetCents"]>0)
                throw new Hub.Failure(Ui.T("请提供单次预估费用，再设置预算。","Enter a per-call estimate to use a budget."));
            next["mode"]=modes[route.SelectedIndex];
            next["model"]=models[model.SelectedIndex];
            return new JavaScriptSerializer().Serialize(next);
        }

        Task SaveSettings()
        {
            return Guard(Ui.T("正在保存…","Saving…"),async delegate {
                string payload=PreferenceInput(await Hub.Call("settings",null,true));
                Json saved=await Hub.Call("settings --stdin",payload,true);
                VerifySaved(new JavaScriptSerializer().Deserialize<Json>(payload),saved);
                DisplaySettings(saved);
                SetNote(Ui.T("已保存。新任务将使用更新后的偏好。","Saved. New jobs will use the updated settings."),Ink.Good);
            });
        }

        static void VerifySaved(Json requested,Json saved)
        {
            if (requested.Keys.Any(k=>!saved.ContainsKey(k) || !Object.Equals(requested[k],saved[k])))
                throw new Hub.Failure(Ui.T("保存结果未确认，请重新读取。","Save unconfirmed. Reload settings."));
        }

        void DisplayDesktop(Json data)
        {
            int l=data==null ? -1 : Array.IndexOf(languages,Hub.Field(data,"language"));
            int t=data==null ? -1 : Array.IndexOf(themes,Hub.Field(data,"theme"));
            bool valid=l>=0 && t>=0 && new [] {"autoStart","silent","autoUpdate"}.All(k=>data.ContainsKey(k) && data[k] is bool);
            desktop=valid ? data : null;
            language.SelectedIndex=Math.Max(0,l);
            theme.SelectedIndex=Math.Max(0,t);
            autoStart.Checked=valid && Hub.Flag(data,"autoStart");
            silentStart.Checked=autoStart.Checked && Hub.Flag(data,"silent");
            autoUpdate.Checked=valid && Hub.Flag(data,"autoUpdate");
            language.Enabled=theme.Enabled=autoStart.Enabled=silentStart.Enabled=autoUpdate.Enabled=valid;
            DesktopChanged();
        }

        Json DesktopInput()
        {
            return new Json {
                {"language",languages[language.SelectedIndex]}, {"theme",themes[theme.SelectedIndex]},
                {"autoStart",autoStart.Checked},{"silent",autoStart.Checked && silentStart.Checked},{"autoUpdate",autoUpdate.Checked}
            };
        }

        bool DesktopDirty()
        {
            return desktop!=null && DesktopInput().Any(item=>!Object.Equals(desktop[item.Key],item.Value));
        }

        void DesktopChanged()
        {
            silentLabel.Visible=silentStart.Visible=autoStart.Checked;
            saveDesktop.Enabled=DesktopDirty();
        }

        Task SaveDesktop()
        {
            return Guard(Ui.T("正在保存…","Saving…"),async delegate {
                Json requested=DesktopInput();
                Json current=await Hub.Call("desktop preferences",null,true);
                if (desktop==null || requested.Keys.Any(k=>!current.ContainsKey(k) || !Object.Equals(desktop[k],current[k])))
                    throw new Hub.Failure(Ui.T("设置已改变。请运行诊断来重新读取。","Settings changed. Run Diagnostics to reload."));
                Json saved=await Hub.Call("desktop save --stdin",new JavaScriptSerializer().Serialize(requested),true);
                VerifySaved(requested,saved);
                if (Hub.Flag(saved,"autoUpdate") && !Hub.Flag(desktop,"autoUpdate")) nextUpdate=DateTime.MinValue;
                DisplayDesktop(saved);
                SetNote(Ui.T("已保存桌面设置。","Desktop settings saved."),Ink.Good);
                Program.Reopen=Ui.Language!=Hub.Field(saved,"language");
                if (!Program.Reopen) ApplyTheme(Ink.IsDark(Hub.Field(saved,"theme")));
            });
        }

        Toggle PreferenceSwitch(Panel p, string name, int x, int y, int w, out Label label)
        {
            label=Caption(p,name,x,y+5,w-50);
            var toggle=Place(p,new Toggle {AccessibleName=name},x+w-46,y,46,32);
            label.Cursor=Cursors.Hand;
            label.Click+=delegate { if (toggle.Enabled) toggle.Checked=!toggle.Checked; };
            toggle.CheckedChanged+=delegate { DesktopChanged(); };
            return toggle;
        }

        void BuildSettings(Panel p)
        {
            Copy(p,Ui.T("设置","Settings"),0,0,310,38,23,Ink.Body,true);
            language=Choice(p,Ui.T("界面语言","Language"),new [] {Ui.T("跟随系统","System default"),"English",Ui.T("简体中文","Chinese (Simplified)")},0,49,223);
            theme=Choice(p,Ui.T("外观","Appearance"),new [] {Ui.T("跟随系统","System default"),Ui.T("浅色","Light"),Ui.T("深色","Dark")},251,49,231);
            Label caption;
            autoStart=PreferenceSwitch(p,Ui.T("开机自启","Launch at sign-in"),0,118,223,out caption);
            silentStart=PreferenceSwitch(p,Ui.T("静默启动到托盘","Start in the tray"),251,118,231,out silentLabel);
            Rule(p,164);
            autoUpdate=PreferenceSwitch(p,Ui.T("自动更新","Automatic updates"),0,176,223,out caption);
            Copy(p,Ui.T("打开时检查，之后每 24 小时一次。","At launch and every 24 hours."),251,176,231,32,12,Ink.Muted,false);
            saveDesktop=ButtonFor(p,Ui.T("保存设置","Save settings"),343,1,139,35,true,async delegate { await SaveDesktop(); });
            language.SelectedIndexChanged+=delegate { DesktopChanged(); };
            theme.SelectedIndexChanged+=delegate { DesktopChanged(); };
            versionLine=Copy(p,Ui.Format("当前版本 v{0}  ·  GitHub 稳定版","Version {0}  ·  GitHub stable releases",AppVersion),0,211,PageWidth,38,13,Ink.Muted,false);
            checkUpdate=ButtonFor(p,Ui.T("检查更新","Check for updates"),0,258,166,36,false,async delegate { await CheckUpdate(false); });
            applyUpdate=ButtonFor(p,Ui.T("安装更新","Install update"),178,258,150,36,true,async delegate { await CheckUpdate(true); });
            applyUpdate.Enabled=false;
            Rule(p,311);
            Caption(p,Ui.T("本机维护","Local installation"),0,321,PageWidth);
            healthLine=Copy(p,Ui.T("检查运行环境和已部署的技能。","Check runtime and installed skills."),0,347,PageWidth,45,13,Ink.Muted,false);
            ButtonFor(p,Ui.T("重新诊断","Diagnostics"),0,407,137,36,false,async delegate {
                await Guard(Ui.T("正在诊断…","Checking…"),async delegate {
                    await Scan(new Json[0]);
                    await ReadStatus();
                    DisplaySettings(await Hub.Call("settings",null,true));
                    DisplayDesktop(await Hub.Call("desktop preferences",null,true));
                    SetNote(!engineReady ? Ui.T("配套引擎未通过检查，请检查安装包。","Companion engine check failed. Check the package files.") :
                        Ui.T("配套引擎检查通过。已刷新部署清单和偏好。","Companion engine verified. Refreshed agents and defaults."), engineReady ? Ink.Good : Ink.Error);
                });
            });
            fix=ButtonFor(p,Ui.T("修复安装","Repair"),149,407,125,36,false,Repair);
            remove=ButtonFor(p,Ui.T("移除共享技能","Uninstall skill"),286,407,196,36,false,Uninstall);
            remove.Enabled=fix.Enabled=false;
        }

        bool AutomaticUpdateDue()
        {
            return !busy && !updating && desktop!=null && Hub.Flag(desktop,"autoUpdate") &&
                !DesktopDirty() && DateTime.UtcNow>=nextUpdate;
        }

        async void CheckAutomaticUpdate()
        {
            if (AutomaticUpdateDue()) await CheckUpdate(false,true);
        }

        async Task CheckUpdate(bool apply, bool automatic=false)
        {
            if (busy || updating) return;
            if (apply && !Ask(Ui.T("安装更新","Install update"),
                Ui.T("将安装最新稳定版，切换共享 CLI 并重新打开管理器。运行中的 Agent 保持不变。",
                    "Install the stable release and reopen the manager? Active agents will stay open."))) return;
            updating=true;
            nextUpdate=DateTime.UtcNow.AddDays(1);
            applyUpdate.Enabled=checkUpdate.Enabled=false;
            versionLine.Text=Ui.T("正在查询 GitHub…","Checking GitHub…");
            try
            {
                if (!apply)
                {
                    // Do not block navigation while a background check waits for GitHub.
                    Json info=await Hub.Call("agents update",null,true);
                    if (IsDisposed) return;
                    DisplayUpdate(info);
                    if (!automatic || !Hub.Flag(info,"available") || Hub.Flag(info,"installed")) return;
                    if (busy || DesktopDirty() || !Hub.Flag(desktop,"autoUpdate"))
                    {
                        nextUpdate=DateTime.UtcNow.AddMinutes(1);
                        return;
                    }
                }
                await Guard(Ui.T("正在下载并校验更新…","Downloading and verifying…"),async delegate {
                    versionLine.Text=Ui.T("正在安装更新…","Installing update…");
                    try
                    {
                        Json info=await Hub.Call(startHidden ? "agents update --apply --quiet" : "agents update --apply",null,true);
                        DisplayUpdate(info);
                        // The CLI starts the verified manager and refreshes the login entry.
                        if (Hub.Flag(info,"installed")) BeginInvoke((Action)Close);
                        else SetNote(versionLine.Text,Ink.Muted);
                    }
                    catch { UpdateFailed(); throw; }
                });
            }
            catch (Exception) { if (!IsDisposed) UpdateFailed(); }
            finally
            {
                updating=false;
                if (!IsDisposed) checkUpdate.Enabled=true;
            }
        }

        void UpdateFailed()
        {
            versionLine.Text=Ui.T("无法确认更新。请检查网络和配套 CLI 后重试。","Update unconfirmed. Check your connection and companion CLI, then retry.");
            versionLine.ForeColor=Ink.Error;
        }

        void DisplayUpdate(Json info)
        {
            string version=Hub.Field(info,"version");
            if (String.IsNullOrWhiteSpace(version) || !new [] {"available","installed"}.All(k=>info.ContainsKey(k) && info[k] is bool))
                throw new Hub.Failure(Ui.T("无法确认发布版本。","Could not confirm release metadata."));
            bool installed=Hub.Flag(info,"installed");
            // Guard disables the parent during a call. Enabled reflects the parent too.
            bool available=Hub.Flag(info,"available") && !installed;
            applyUpdate.Enabled=available;
            versionLine.ForeColor=available ? Ink.Accent : Ink.Good;
            versionLine.Text=installed ? Ui.Format("已安装 {0}。运行中的 Agent 保持不变。","Installed {0}. Active agents stayed open.",version) :
                available ? Ui.Format("发现稳定版 {0}。安装时会校验下载的文件。","Stable release {0} available. Downloads are verified before use.",version) :
                Ui.Format("已是最新稳定版。GitHub 当前版本为 {0}。","Up to date. GitHub stable release {0}.",version);
        }

        IEnumerable<string> RepairIds()
        {
            return agents.Where(a=>Hub.Flag(a,"repairable") && Hub.Flag(a,"detected") &&
                (!Hub.Flag(a,"installed") || !Hub.Flag(a,"runtimeOk"))).Select(a=>Hub.Field(a,"id"));
        }

        async void Repair(object o, EventArgs e)
        {
            if (!scanned || !RepairIds().Any() || !Ask(Ui.T("修复安装","Repair installation"),
                Ui.Format("仅修复 Hub 管理的组件。受影响的目标为 {0}。","Repair only Hub-managed components for {0}?",String.Join(", ",RepairIds())))) return;
            await Guard(Ui.T("正在修复…","Repairing…"),async delegate {
                string[] ids=RepairIds().ToArray();
                var reply=await Hub.Call("agents repair --stdin",new JavaScriptSerializer().Serialize(new Json {{"targets",ids}}),true);
                var results=Hub.Rows(reply,"results");
                await Scan(results);
                bool ok=results.Length==ids.Length && results.All(r=>ids.Contains(Hub.Field(r,"id")) && Hub.Flag(r,"success"));
                SetNote(ok ? Ui.T("修复完成。","Repair complete.") : Ui.T("部分组件未修复，请在 Agent 管理中查看详情。","Some items could not be repaired. Check Agents."),ok ? Ink.Good : Ink.Error);
            });
        }

        async void Uninstall(object o, EventArgs e)
        {
            if (!scanned || !Ask(Ui.T("移除共享技能","Uninstall shared skill"),
                Ui.T("将移除此电脑所有 Agent 共用的 Hub 技能和受管链接。保留账号、已生成的图片和运行组件。","Remove the shared Hub skill and managed links for all agents on this PC? Accounts, images and runtime files stay in place."))) return;
            await Guard(Ui.T("正在移除…","Removing skill…"),async delegate {
                var reply=await Hub.Call("agents uninstall --confirm",null,true);
                bool ok=Hub.Flag(reply,"removed");
                await Scan(new Json[0]);
                SetNote(ok ? Ui.T("共享技能已移除，账号与运行组件已保留。","Skill removed. Credentials and runtimes kept.") :
                    Ui.T("未移除共享技能，请核对已安装的组件。","No removal confirmed. Review installed components."),ok ? Ink.Good : Ink.Muted);
            });
        }

        void BuildAccounts(Panel p)
        {
            Copy(p, Ui.T("账号连接","Accounts"), 0, 0, PageWidth, 38, 23, Ink.Body, true);
            Copy(p, Ui.T("可同时连接 ChatGPT 订阅和 OpenAI API，两者分别计费。","ChatGPT and the OpenAI API can both be connected. Billing is separate."), 0, 42, PageWidth, 28, 13, Ink.Muted, false);
            Caption(p, Ui.T("ChatGPT 订阅","ChatGPT subscription"), 0, 93, 290);
            accountHint = Copy(p, "", 0, 116, 332, 49, 13, Ink.Muted, false);
            login = ButtonFor(p, Ui.T("登录 ChatGPT","Sign in"), 350, 111, 132, 38, false, Login);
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
            Copy(p, Ui.T("Agent 管理","Agents"), 0, 0, 143, 38, 23, Ink.Body, true);
            Caption(p,Ui.T("搜索","Search"),145,7,56);
            search=Place(p,new Entry(S(8)),203,1,160,35);
            search.Box.AccessibleName=Ui.T("搜索所有 Agent","Search all agents");
            search.Box.TextChanged+=delegate { FilterAgents(); };
            search.Box.KeyDown+=delegate(object sender,KeyEventArgs e) {
                if (e.KeyCode==Keys.Escape) { search.Box.Clear(); e.SuppressKeyPress=true; }
            };
            ButtonFor(p, Ui.T("重新扫描","Scan again"), 375, 1, 107, 35, false, async delegate { await RefreshScan(); });
            summary = Copy(p, Ui.T("正在检测本机上的 Agent…","Looking for agents on this PC…"), 0, 43, 332, 28, 13, Ink.Muted, false);
            showCatalog=ButtonFor(p,Ui.T("显示全部","Show all"),344,42,138,30,false,delegate {
                if (search.Box.TextLength>0) search.Box.Clear();
                else { allAgents=!allAgents; FilterAgents(); }
            });
            showCatalog.Enabled=false;
            Rule(p, 78);
            targets = Place(p, new Panel { AutoScroll=true, AccessibleName=Ui.T("部署目标","Installation targets") }, 0, 82, PageWidth, 300);
            Rule(p, 386);
            guidance = Copy(p, Ui.T("共享目录中的技能也可被其他兼容客户端发现。","Other compatible agents can discover shared skills."), 0, 392, 346, 60, 12, Ink.Muted, false);
            ButtonFor(p, Ui.T("导出技能包","Export skill"), 359, 403, 123, 36, false, Export);
        }

        void FilterAgents()
        {
            if (!scanned) return;
            string q=search.Box.Text.Trim().Replace(" ","");
            bool searching=q.Length>0;
            int count=0;
            targets.SuspendLayout();
            try
            {
                targets.AutoScrollPosition=Point.Empty;
                foreach (Json target in agents)
                {
                    string id=Hub.Field(target,"id");
                    var row=boxes[id].Parent;
                    string haystack=String.Join("|",Ui.Name(target),Hub.Field(target,"name"),id).Replace(" ","");
                    bool match=searching ? haystack.IndexOf(q,StringComparison.OrdinalIgnoreCase)>=0 :
                        allAgents || Hub.Flag(target,"installed") || Hub.Flag(target,"detected");
                    row.Visible=match;
                    if (match) row.Top=S(count++*60);
                }
                noResults.Visible=count==0;
                noResults.Text=searching ? Ui.T("没有匹配的 Agent。请尝试其他名称。","No matching agents. Try another name.") :
                    Ui.T("没有发现部署目标。你仍可导出技能包。","No agents found. You can still export the skill.");
            }
            finally { targets.ResumeLayout(true); }
            showCatalog.Enabled=true;
            showCatalog.Text=search.Box.TextLength>0 ? Ui.T("清除搜索","Clear search") :
                allAgents ? Ui.T("只看本机","This PC only") : Ui.Format("显示全部 ({0})","Show all ({0})",agents.Length);
            summary.Text=searching ? Ui.Format("匹配 {0} 个 Agent",count==1 ? "{0} match" : "{0} matches",count) :
                Ui.Format("检测到 {0} 个 Agent，可安装或更新 {1} 个。","{0} detected  ·  {1} ready to install or update",
                    agents.Count(t=>Hub.Flag(t,"detected")),agents.Count(Hub.Eligible));
        }

        void AddTarget(Json target, int y, int width, Json receipt)
        {
            string id = Hub.Field(target,"id"), name = Ui.Name(target);
            bool detected = Hub.Flag(target,"detected"), installed = Hub.Flag(target,"installed");
            bool allowed = Hub.Eligible(target), update = Hub.Flag(target,"update");
            bool managed=Hub.Flag(target,"canManage"), active=Hub.Enabled(target);
            bool manual=detected && Ui.ReasonCode(target)=="import";
            bool toggle=managed && installed, action=toggle || (managed && allowed) || manual;
            int end=width-(toggle ? 146 : action ? 101 : 10);
            var row = Place(targets,new Panel(),0,y,width,59);
            var check = Place(row,new CheckBox { AccessibleName=name, Enabled=allowed, Text="",
                CheckAlign=ContentAlignment.MiddleCenter, UseVisualStyleBackColor=false }, 2, 9, 33, 42);
            boxes.Add(id,check);
            var title = Copy(row,name,40,4,end-154,25,14, detected ? Ink.Body : Ink.Muted,true);
            var badge = RightLabel(row,"",end-112,4,112,25,12,Ink.Muted,true);
            badge.Text = !detected ? Ui.T("未检测到","Not detected") : allowed ? update ? Ui.T("可更新","Update available") : Ui.T("可安装","Ready to install") :
                installed && !update ? Ui.T("已启用","Enabled") : Ui.T("暂不可安装","Unavailable");
            badge.ForeColor = allowed ? Ink.Accent : installed && detected && !update ? Ink.Good : Ink.Muted;
            string path = Hub.Field(target,"path");
            string reason = Ui.Reason(target);
            if (manual) badge.Text = Ui.T("手动导入","Manual import");
            if (toggle && !active) { badge.Text=Ui.T("已关闭","Disabled"); badge.ForeColor=Ink.Muted; }
            if (action)
            {
                string text=manual ? Ui.T("导出","Export") : toggle ? Ui.T("卸载","Uninstall") : Ui.T("安装","Install");
                var button=ButtonFor(row,text,end+9,12,82,34,false,async delegate {
                    if (manual) Export(null,EventArgs.Empty);
                    else await Manage(target,toggle ? "uninstall" : "install");
                });
                button.AccessibleName=Ui.Format("{0} {1} 的技能","{0} skill for {1}",text,name);
                if (toggle)
                {
                    var enabled=Place(row,new Toggle { Checked=active,AutoCheck=false,
                        AccessibleName=Ui.Format("为 {0} 启用技能","Enable skill for {0}",name) },width-49,13,46,32);
                    help.SetToolTip(enabled,active ? Ui.T("关闭此 Agent 的技能","Disable this skill") : Ui.T("启用此 Agent 的技能","Enable this skill"));
                    enabled.Click+=async delegate { await Manage(target,active ? "disable" : "enable"); };
                }
            }
            if (receipt != null)
            {
                bool success = Hub.Flag(receipt,"success");
                badge.Text = success ? Ui.T("部署成功","Installed") : Ui.T("未完成","Incomplete");
                badge.ForeColor = success ? Ink.Good : Ink.Error;
                if (!success) reason = Ui.Reason(receipt);
            }
            string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile).TrimEnd('\\');
            if (home.Length > 0 && path.StartsWith(home+"\\", StringComparison.OrdinalIgnoreCase)) path = "~"+path.Substring(home.Length);
            string line = !String.IsNullOrEmpty(reason) && (!installed && !allowed || receipt != null) ? reason : path;
            if (String.IsNullOrWhiteSpace(line)) line = detected ? Ui.T("安装位置由 Hub 管理","Hub manages the install location") : Ui.T("未找到可用的客户端","No compatible app found");
            var detail = Copy(row,line,40,28,end-40,23,12,Ink.Muted,false);
            string executable=Hub.Field(target,"executable");
            string version=Hub.Field(target,"version");
            string channel=Hub.Field(target,"channel");
            string client=channel=="editor" ? Ui.T("编辑器","Editor") : Hub.Flag(target,"callable") ? Ui.T("已发现 CLI","CLI found") : Ui.T("客户端","Client");
            string detailText=client+(version=="" ? "" : "  "+version);
            if (detected && installed && !update && receipt==null && Ui.ReasonCode(target)!="import" && channel!="")
            {
                decimal? count=Measure(target,"generations");
                string auth=Hub.Field(target,"login");
                string signIn=auth=="signedIn" ? Ui.T("已登录","Signed in") :
                    auth=="signedOut" ? Ui.T("未登录","Signed out") : Ui.T("登录状态未知","Login unknown");
                detail.Text=client+"  ·  "+signIn+"  ·  "+(count>0 ?
                    Ui.Format("已生图 {0} 次","{0} saved",count) : Ui.T("未记录生图","No images"));
                if (!Hub.Flag(target,"runtimeOk")) { badge.Text=Ui.T("请检查运行组件","Check runtime"); badge.ForeColor=Ink.Error; }
            }
            string hint = String.Join("\n",new [] {name,detail.Text,detailText,executable,path,reason}.Where(s => !String.IsNullOrWhiteSpace(s)).Distinct());
            foreach (var item in new Control[] { row, title, badge, detail })
            {
                if (hint.Length > 0) help.SetToolTip(item,hint);
                if (!allowed) continue;
                item.Cursor = Cursors.Hand;
                item.Click += delegate { check.Checked = !check.Checked; };
            }
            check.CheckedChanged += delegate {
                row.BackColor = check.Checked ? Ink.Tint : Ink.Surface;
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
            // Legacy companions do not understand Codex opt-in.
            agents = items.Where(t => !String.Equals(Hub.Field(t,"id"),"chatgpt",StringComparison.OrdinalIgnoreCase) &&
                (!String.Equals(Hub.Field(t,"id"),"codex",StringComparison.OrdinalIgnoreCase) ||
                    (t.ContainsKey("enabled") && t["enabled"] is bool && t.ContainsKey("canManage") && t["canManage"] is bool)))
                .OrderByDescending(t => Hub.Flag(t,"installed")).ThenByDescending(t => Hub.Flag(t,"detected")).ToArray();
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
                noResults=Copy(targets,"",0,94,PageWidth,46,14,Ink.Muted,false);
                FilterAgents();
            }
            finally { targets.ResumeLayout(true); }
            int count = agents.Count(t => Hub.Flag(t,"detected"));
            bool damaged=agents.Any(a=>Hub.Flag(a,"installed") && a.ContainsKey("runtimeOk") && !Hub.Flag(a,"runtimeOk"));
            int repairCount=RepairIds().Count();
            fix.Enabled=repairCount>0;
            remove.Enabled=agents.Any(a=>Hub.Flag(a,"installed")) || repairCount>0;
            healthLine.ForeColor=damaged || repairCount>0 ? Ink.Error : Ink.Muted;
            healthLine.Text=Ui.Format("检测到 {0} 个 Agent，可修复 {1} 个。\n运行中的任务不受影响。移除共享技能会影响所有 Agent。",
                "{0} agents detected  ·  {1} repairable\nRemoving the shared skill affects every compatible agent.",count,repairCount);
            UpdateHome();
            guidance.Text=Ui.T("左侧可勾选多个 Agent。右侧开关和卸载仅管理画图技能，保留客户端和账号。",
                "Select several agents on the left. Switches and Uninstall affect the image skill only.");
            UpdateSelection();
        }

        async Task Manage(Json target,string operation)
        {
            string id=Hub.Field(target,"id");
            if (!scanned || !Hub.Flag(target,"canManage")) return;
            var pending=Selected();
            int scroll=-targets.AutoScrollPosition.Y;
            await Guard(Ui.Format("正在更新 {0} 的技能…","Updating the skill for {0}…",Ui.Name(target)),async delegate {
                var payload=new JavaScriptSerializer().Serialize(new Json {{"id",id},{"operation",operation}});
                Json result=null;
                try { result=await Hub.Call("agents manage --stdin",payload,true); }
                catch (Hub.Failure) { /* Rescan even if the CLI could not confirm its changes. */ }
                await Scan(new Json[0]);
                foreach (var agent in agents.Where(Hub.Eligible)) {
                    string key=Hub.Field(agent,"id");
                    if (key!=id && pending.Contains(key)) boxes[key].Checked=true;
                }
                targets.AutoScrollPosition=new Point(0,scroll);
                Json current=agents.FirstOrDefault(a=>Hub.Field(a,"id")==id);
                if (!ManageConfirmed(id,operation,result,current))
                    throw new Hub.Failure(Ui.Format("未确认 {0} 的变更，请核对当前状态。","Could not confirm changes for {0}. Review its current state.",Ui.Name(target)));
                SetNote(Ui.Format("已更新 {0} 的技能。可在新会话中查看。","Updated the skill for {0}. Changes apply to new sessions.",Ui.Name(target)),Ink.Good);
            });
        }

        static bool ManageConfirmed(string id,string operation,Json result,Json current)
        {
            return current!=null && result!=null && Hub.Field(result,"id")==id && Hub.Flag(result,"success") &&
                Hub.Flag(current,"installed")==(operation!="uninstall") &&
                Hub.Enabled(current)==(operation=="enable" || operation=="install");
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
            {
                var names=agents.Where(a=>selected.Contains(Hub.Field(a,"id"))).Select(Ui.Name).ToArray();
                SetNote(count > 0 ? Ui.Format("已选 {0}  ·  {1}",
                    "{0} selected  ·  {1}",Ui.Agents(count),String.Join(", ",names.Take(2))+(count>2 ? "…" : "")) :
                    !scanned ? Ui.T("扫描本机后，选择要部署的 Agent。","Scan this PC and choose your agents.") :
                    agents.Any(Hub.Eligible) ? Ui.T("勾选目标后，一键部署 Skill 和命令行工具。","Choose agents to install the skill and CLI.") :
                    Ui.T("没有可部署的目标。可重新扫描或导出技能包。","No agents ready. Scan again or export the skill."), Ink.Muted);
                help.SetToolTip(notice,String.Join(", ",names));
            }
        }

        async Task Scan(Json[] results)
        {
            scanned = false;
            fix.Enabled=remove.Enabled=false;
            targets.Enabled = false;
            showCatalog.Enabled=false;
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
                SetNote(agents.Any(Hub.Eligible) ? Ui.T("请选择要安装或更新的 Agent。","Choose the agents to install or update.") :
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

        void Switch(int index, bool showTasks=false)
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
            else if (index == Home)
            {
                UpdateHome();
                SetNote(quotaRead ? stamp.Text : Ui.T("可手动刷新本机与订阅状态。","Refresh to check your installation and subscription."),Ink.Muted);
            }
            else if (index == Defaults || index == Settings)
            {
                if ((index==Settings ? desktop : preferences)==null) SetNote(Ui.T("设置不可用。请检查配套 CLI，再运行诊断。","Settings unavailable. Check the companion CLI and run Diagnostics."),Ink.Error);
                else SetNote(index==Defaults ? Ui.T("新请求使用保存的偏好。仅订阅模式不会自动改用 API。","New requests use saved defaults. Subscription requests never fall back to paid calls.") :
                    Ui.T("版本更新与修复仅影响后续任务，已有会话无需重启。","Updates and repairs apply to future jobs. Active sessions stay open."),Ink.Muted);
            }
            else if (index==Usage) ShowActivity(showTasks);
        }

        void SetNote(string message, Color color)
        {
            notice.Text = message;
            notice.ForeColor = color;
        }

        void BuildQuota(Panel p)
        {
            Copy(p,Ui.T("额度与用量","Usage"),0,0,220,38,23,Ink.Body,true);
            ButtonFor(p,Ui.T("任务与统计","Tasks & stats"),236,1,129,35,false,delegate { ShowActivity(true); });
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

        void BuildQueue(Panel p)
        {
            queue=Place(p,new Panel { BackColor=Ink.Surface,Visible=false },0,0,PageWidth,455);
            queue.BringToFront();
            Copy(queue,Ui.T("任务与统计","Tasks & stats"),0,0,235,38,23,Ink.Body,true);
            ButtonFor(queue,Ui.T("额度与用量","Usage"),236,1,129,35,false,delegate { ShowActivity(false); });
            ButtonFor(queue,Ui.T("刷新","Refresh"),375,1,107,35,false,delegate { ReadTasks(); });
            extra=Copy(queue,Absent,0,52,PageWidth,25,14,Ink.Body,true);
            estimate=Copy(queue,Absent,0,80,PageWidth,25,12,Ink.Muted,false);
            byAgent=Copy(queue,Absent,0,107,PageWidth,40,12,Ink.Muted,false);
            Rule(queue,157);
            queueStatus=Copy(queue,Ui.T("本机批量任务","Local batches"),0,167,PageWidth,26,14,Ink.Body,true);
            taskRows=Place(queue,new Panel {AutoScroll=true,AccessibleName=Ui.T("批量任务列表","Batch list")},0,200,PageWidth,251);
        }

        void ShowActivity(bool showTasks)
        {
            if (busy) return;
            foreach (Control c in pages[Usage].Controls)
                if (c!=queue) c.Visible=!showTasks;
            showingTasks=showTasks;
            queue.Visible=showTasks;
            if (showTasks) queue.BringToFront();
            else DisplayQuota(lastQuota);
            SetNote(showTasks ? Ui.T("任务记录不保存提示词。要继续任务，请在 Agent 原项目中使用原始任务清单。",
                "Journals omit prompts. Resume in the original agent project using the saved manifest.") :
                Ui.T("时间均为本机时间。仅在首次查看和手动刷新时查询。","All times are local. Usage loads on first view and when you refresh."),Ink.Muted);
#if !OFFLINE
            if (showTasks) ReadTasks();
            else if (!quotaRead) ReadQuota();
#endif
        }

        static string TaskState(string state)
        {
            switch (state)
            {
                case "running": return Ui.T("运行中","Running");
                case "paused": return Ui.T("已暂停","Paused");
                case "cancelled": return Ui.T("已取消","Cancelled");
                case "completed": return Ui.T("已完成","Complete");
                case "queued": return Ui.T("排队中","Queued");
                case "uncertain": return Ui.T("需核对","Verify");
                case "review": return Ui.T("待审阅","Review");
                case "limited": return Ui.T("达到上限","At limit");
                default: return Ui.T("未知","Unknown");
            }
        }

        void DisplayTasks(Json data)
        {
            var list=Hub.Rows(data,"tasks").OrderByDescending(t=>Measure(t,"updatedAt")).ToArray();
            queueStatus.Text=Ui.Format("本机批量任务  ·  {0}","Local batches  ·  {0}",list.Length);
            taskRows.SuspendLayout();
            try
            {
                while (taskRows.Controls.Count!=0) taskRows.Controls[0].Dispose();
                taskRows.AutoScrollPosition=Point.Empty;
                int w=list.Length>4 ? PageWidth-(int)Math.Ceiling(SystemInformation.VerticalScrollBarWidth/scale)-4 : PageWidth;
                int y=0;
                foreach (var task in list.Take(100))
                {
                    string id=Hub.Field(task,"id"),state=Hub.Field(task,"state");
                    var row=Place(taskRows,new Panel {BackColor=Ink.Fog},0,y,w,57);
                    Copy(row,id,9,4,w-290,24,14,Ink.Body,true);
                    var badge=RightLabel(row,TaskState(state),w-276,4,92,24,12,
                        state=="completed" ? Ink.Good : state=="uncertain" || state=="limited" ? Ink.Error : Ink.Accent,true);
                    string progress=Ui.Format("完成 {0}/{1}  ·  待审 {2}  ·  需核对 {3}",
                        "{0}/{1} saved  ·  {2} review  ·  {3} uncertain",
                        Hub.Field(task,"completed"),Hub.Field(task,"total"),Hub.Field(task,"review"),Hub.Field(task,"uncertain"));
                    Copy(row,progress,9,27,w-183,24,12,Ink.Muted,false);
                    badge.AccessibleName=id+" "+badge.Text;
                    if (state=="running" || state=="queued")
                        ButtonFor(row,Ui.T("暂停","Pause"),w-164,11,75,34,false,delegate { ControlTask(id,true); });
                    if (new [] {"running","queued","paused","review","uncertain","limited"}.Contains(state))
                        ButtonFor(row,Ui.T("取消","Cancel"),w-82,11,75,34,false,delegate { ControlTask(id,false); });
                    y+=62;
                }
                if (list.Length>100) Copy(taskRows,Ui.T("显示最近 100 项。使用 CLI 查看完整列表。","Showing 100 recent batches. See the CLI for all batches."),0,y,w,38,12,Ink.Muted,false);
                if (list.Length==0) Copy(taskRows,Ui.T("暂时没有批量任务。请在 Agent 中发起批量创作。","No batches yet. Start a batch in your agent."),0,15,PageWidth,40,13,Ink.Muted,false);
            }
            finally { taskRows.ResumeLayout(true); }
        }

        async void ControlTask(string id, bool pause)
        {
            if (!Ask(pause ? Ui.T("暂停任务","Pause batch") : Ui.T("取消任务","Cancel batch"),
                Ui.Format("停止为 {0} 提交新请求？已提交的请求可能仍会完成并消耗额度。","Stop new submissions for {0}? In-flight requests can still finish and consume allowance.",id))) return;
            await Guard(Ui.T("正在更改任务…","Updating batch…"),async delegate {
                string payload=new JavaScriptSerializer().Serialize(new Json {{"id",id},{"action",pause ? "pause" : "cancel"}});
                // Large batches can return a long receipt. Refresh with the summary command.
                await Hub.Call("batch --stdin",payload,false);
                DisplayTasks(await Hub.Call("tasks",null,true));
                SetNote(pause ? Ui.T("已请求暂停。请在原项目中使用原任务清单继续。","Pause requested. Resume with the original project manifest.") :
                    Ui.T("已请求取消。已发出的请求可能仍会完成。","Cancellation requested. In-flight requests can still finish."),Ink.Muted);
            });
        }

        async void ReadTasks()
        {
            await Guard(Ui.T("正在读取任务…","Loading batches…"),async delegate {
                DisplayTasks(await Hub.Call("tasks",null,true));
                await FetchUsage();
                SetNote(Ui.T("任务记录不保存提示词。要继续任务，请在 Agent 原项目中使用原始任务清单。",
                    "Journals omit prompts. Resume in the original agent project using the saved manifest."),Ink.Muted);
            });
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
            lastQuota=data;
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
            track.Visible = !showingTasks && amount.HasValue && amount <= 100;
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
            extra.Text=Hub.Flag(local,"available") && Measure(local,"week").HasValue ?
                Ui.Format("本周 {0} 张  ·  本月 {1} 张  ·  失败 {2} 次  ·  重试 {3} 次",
                    "Week {0}   ·   Month {1}   ·   Failed {2}   ·   Retried {3}",
                    Hub.Field(local,"week"),Hub.Field(local,"month"),Hub.Field(local,"failures"),Hub.Field(local,"retries")) : Absent;
            decimal? cost=Measure(local,"estimatedCents");
            estimate.Text=cost.HasValue ? Ui.Format("累计预估费用  USD {0:0.00}  ·  以官方账单为准","Estimated total USD {0:0.00}  ·  See OpenAI for billed usage",cost/100) : Absent;
            if (Measure(local,"unpriced")>0)
                estimate.Text=Ui.Format("预估 USD {0:0.00}，另有 {1} 次未估价。实际金额以账单为准。","Estimated USD {0:0.00}  ·  {1} calls excluded without a price",cost/100,Hub.Field(local,"unpriced"));
            var counts=Hub.Object(local,"agents");
            byAgent.Text=counts.Count==0 ? Ui.T("暂无按 Agent 统计的数据。","No per-agent counts yet.") :
                String.Join("     ",counts.OrderByDescending(kv=>Measure(counts,kv.Key)).Select(kv=>kv.Key+"  "+Hub.Field(counts,kv.Key)));
            UpdateHome();
        }

        async Task FetchUsage()
        {
            stamp.Text=Ui.T("正在读取…","Loading…");
            try
            {
                DisplayQuota(await Hub.Call("quota",null,true));
                stamp.Text=Ui.Stamp(DateTime.Now);
                quotaRead=true;
            }
            catch
            {
                quotaRead=false;
                DisplayQuota(new Json());
                stamp.Text=Ui.T("查询失败，请手动刷新。","Could not load usage. Refresh to try again.");
                throw;
            }
        }

        async void ReadQuota()
        {
            if (busy) return;
            await Guard(Ui.T("正在查询账号额度和本机记录…","Checking account limits and local usage…"),async delegate {
                await FetchUsage();
                SetNote(Ui.T("仅在首次查看和点击刷新时查询额度。","Usage loads on first view and when you refresh."),Ink.Muted);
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
                if (Program.Reopen) Close();
            }
        }

        void DisplayStatus(Json data)
        {
            engineReady=statusKnown && Hub.Flag(data,"engine");
            bool subError = Hub.Flag(data,"statusError");
            bool hasKey = Hub.Flag(data,"apiKey");
            var codex = Hub.Flag(data,"codexInstalled");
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
            UpdateHome();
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
                    if (previous != signedIn || !statusKnown)
                    {
                        quotaRead=false;
                        stamp.Text=Ui.T("账号状态已变更，请刷新。","Account changed. Refresh to check usage.");
                        DisplayQuota(new Json());
                    }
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

        internal static void CheckLaunch()
        {
            var options=new Json {{"language","system"},{"theme","system"},{"autoStart",true},{"silent",true},{"autoUpdate",true}};
            foreach (bool hidden in new [] {false,true})
            using (var form=new HubForm(1,null,options,true))
            {
                form.ShowInTaskbar=false;
                form.StartPosition=FormStartPosition.Manual;
                form.Location=new Point(-32000,-32000);
                form.Opacity=0;
                form.Visible=true;
                if (form.Visible) throw new Exception("Silent startup flashed a window");
                if (!hidden) {
                    form.RestoreFromTray();
                    if (!form.Visible) throw new Exception("Restore from tray");
                }
                var calls=new List<string>();
                Hub.Fixture=delegate(string command,string input) {
                    calls.Add(command);
                    return new Json {{"available",true},{"version","1.2.1"},{"installed",calls.Count==2}};
                };
                try { form.CheckAutomaticUpdate(); }
                finally { Hub.Fixture=null; }
                if (!calls.SequenceEqual(new [] {"agents update","agents update --apply"+(hidden ? " --quiet" : "")}) ||
                    form.AutomaticUpdateDue()) throw new Exception("Update handover");
                Application.DoEvents();
                if (!form.IsDisposed) throw new Exception("Old manager did not close");
            }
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
            var defaults=new Json {{"language","system"},{"mode","subscription"},{"model",models[0]},{"concurrency",3},{"maxRequests",1000},{"maxPaid",1},{"unitCents",0},{"budgetCents",0}};
            DisplaySettings(defaults);
            var options=new Json {{"language","system"},{"theme","system"},{"autoStart",false},{"silent",false},{"autoUpdate",true}};
            DisplayDesktop(options);
            if (page!=Home || !saveDefaults.Enabled || route.SelectedIndex!=0) throw new Exception("Home or preferences");
            Switch(0);
            var list = new [] {
                SampleAgent("gemini","Gemini CLI",true,false,false),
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
            var legacy = list.Concat(new [] {
                SampleAgent("codex","Codex",true,false,false),
                SampleAgent("chatgpt","ChatGPT",true,false,false)
            }).ToArray();
            var data = json.Deserialize<Json>(json.Serialize(new Json {{"targets",legacy},{"managed",true}}));
            DisplayTargets(data,new Json[0]);
            if (agents.Length!=list.Length || boxes.ContainsKey("codex") || boxes.ContainsKey("chatgpt"))
                throw new Exception("Legacy companions cannot manage Codex or ChatGPT");
            if (install.Enabled || Selected().Length != 0 || boxes.Values.Any(b => b.Checked) ||
                !boxes["opencode"].Enabled || boxes["claude"].Enabled || boxes["qwen"].Enabled || boxes["workbuddy"].Enabled || boxes["doubao"].Enabled)
                throw new Exception("Availability guard");
            try { DeploymentInput(); throw new Exception("No deployment without an explicit choice"); }
            catch (Hub.Failure) { }
            if (Ui.ReasonCode(list[4]) != "import" || Ui.ReasonCode(list[5]) != "import")
                throw new Exception("Legacy and code-based manual imports");
            Snap(dir,"agents");
            boxes["gemini"].Checked = boxes["opencode"].Checked = true;
            if (!install.Enabled || DeploymentInput() != "{\"targets\":[\"gemini\",\"opencode\"]}") throw new Exception("Deployment payload");
            list[0]["installed"] = list[0]["update"] = true;
            DisplayTargets(new Json {{"targets",list},{"managed",false}},new Json[0]);
            if (install.Enabled || Selected().Length != 0 || !boxes["gemini"].Enabled)
                throw new Exception("Rescan must clear choices, including available updates");
            boxes["gemini"].Checked = true;
            if (!install.Enabled || !install.Text.StartsWith(Ui.T("更新所选","Update")) ||
                DeploymentInput() != "{\"targets\":[\"gemini\"]}") throw new Exception("Update action");
            Snap(dir,"update");
            var receipts = new [] {
                new Json {{"id","gemini"},{"success",true},{"reason",""}},
                new Json {{"id","opencode"},{"success",false},{"reasonCode","protected"},{"reason","ignored"}}
            };
            list[0]["canInstall"] = list[0]["update"] = false;
            list[0]["runtimeOk"]=list[0]["callable"]=true;
            list[0]["generations"]=39;
            list[0]["version"]="0.125.0";
            list[0]["channel"]="cli";
            list[1]["canInstall"] = false;
            DisplayTargets(new Json {{"targets",list},{"managed",false}},receipts);
            if (install.Enabled || boxes["opencode"].Enabled || boxes["gemini"].Enabled)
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
            status["engine"]=false;
            status["codexInstalled"] = false;
            DisplayStatus(status);
            if (login.Enabled || engineReady) throw new Exception("Login and engine availability");
            status["engine"]=true;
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
                {"local",new Json {{"available",true},{"today",0},{"total",214},{"subscription",202},{"api",12},
                    {"week",19},{"month",47},{"failures",3},{"retries",2},{"estimatedCents",109},
                    {"agents",new Json {{"gemini",81},{"opencode",74},{"grok",59}}}}}
            };
            DisplayQuota(json.Deserialize<Json>(json.Serialize(quota)));
            if (!track.Visible || bar.Width != (int)Math.Round(track.Width*.89m) || plan.Text != "Pro" || imageRemaining.Text != "89%" || imageReset.Text == Absent ||
                !windows[0].Text.Contains(Ui.T("共享周额度","weekly quota")) || remainingTitle.Text != Ui.T("共享剩余","Shared quota left") || resetTitle.Text != Ui.T("下次重置","Next reset") || totals[0].Text != "0")
                throw new Exception("Shared quota labels");
            Snap(dir,"quota");
            Switch(Home);
            foreach (var agent in list.Take(4)) {
                agent["installed"]=agent["runtimeOk"]=true;
                agent["canInstall"]=agent["update"]=false;
                agent["channel"]=Hub.Field(agent,"id")=="cursor" ? "editor" : "cli";
                agent["callable"]=Hub.Field(agent,"id")!="cursor";
            }
            list[0]["generations"]=81; list[1]["generations"]=74; list[3]["generations"]=59;
            DisplayTargets(new Json {{"targets",list}},new Json[0]);
            if (!homeLeft.Text.Contains("89%") || !homeAgents.Text.Contains("5") || !engineReady) throw new Exception("Overview metrics");
            Snap(dir,"home");
            Switch(0);
            Snap(dir,"installed");
            var managed=new [] {
                SampleAgent("opencode","OpenCode",true,true,false),
                SampleAgent("codex","Codex",true,false,false),
                SampleAgent("deepseek","DeepSeek Harness",true,true,false),
                SampleAgent("antigravity","Antigravity",true,false,false),
                list[5],list[6],list[7]
            };
            foreach (var item in managed) {
                item["canManage"]=Hub.Flag(item,"detected") && Ui.ReasonCode(item)!="import";
                item["enabled"]=Hub.Flag(item,"installed");
            }
            managed[2]["enabled"]=false;
            managed[2]["reasonCode"]="disabled";
            DisplayTargets(new Json {{"targets",managed}},new Json[0]);
            if (Selected().Length!=0 || !boxes["codex"].Enabled || boxes["deepseek"].Enabled ||
                !boxes["opencode"].Parent.Controls.OfType<Toggle>().Single().Checked ||
                boxes["deepseek"].Parent.Controls.OfType<Toggle>().Single().Checked ||
                boxes["doubao"].Parent.Controls.OfType<Toggle>().Any()) throw new Exception("Agent switches");
            var success=new Json {{"id","deepseek"},{"success",true}};
            if (!ManageConfirmed("deepseek","disable",success,managed[2]) ||
                ManageConfirmed("deepseek","enable",success,managed[2]) ||
                ManageConfirmed("codex","uninstall",success,managed[1])) throw new Exception("Manage confirmation");
            Snap(dir,"managed");
            boxes["codex"].Checked=true;
            if (boxes["qwen"].Parent.Visible) throw new Exception("Missing agents should start collapsed");
            showCatalog.PerformClick();
            if (!boxes["qwen"].Parent.Visible) throw new Exception("Expanded catalog");
            showCatalog.PerformClick();
            search.Box.Text="qwen";
            if (!boxes["qwen"].Parent.Visible || boxes["codex"].Parent.Visible || noResults.Visible)
                throw new Exception("Search full catalog");
            search.Box.Text="missing agent";
            if (!noResults.Visible) throw new Exception("Missing match");
            search.Box.Text="deepSeek";
            Snap(dir,"search");
            showCatalog.PerformClick();
            if (boxes["qwen"].Parent.Visible || !boxes["codex"].Parent.Visible) throw new Exception("Clear search");
            if (DeploymentInput()!="{\"targets\":[\"codex\"]}") throw new Exception("Explicit Codex opt-in");
            Hub.Fixture=delegate(string command,string input) {
                if (command=="agents scan") return new Json {{"targets",managed}};
                var request=json.Deserialize<Json>(input);
                if (command!="agents manage --stdin" || Hub.Field(request,"operation")!="enable" || Hub.Field(request,"id")!="deepseek")
                    throw new Exception("Unexpected agent request");
                managed[2]["enabled"]=true;
                return success;
            };
            try { Manage(managed[2],"enable").GetAwaiter().GetResult(); }
            finally { Hub.Fixture=null; }
            if (!boxes["deepseek"].Parent.Controls.OfType<Toggle>().Single().Checked || !boxes["codex"].Checked || notice.ForeColor!=Ink.Good)
                throw new Exception("Managed operation or pending selection");
            DisplayTargets(new Json {{"targets",list}},new Json[0]);
            Switch(Defaults);
            Snap(dir,"defaults");
            route.SelectedIndex=1;
            numbers["unitCents"].Value=7;
            numbers["budgetCents"].Value=70;
            if (!capHint.Text.Contains("0.07")) throw new Exception("Estimated cap");
            string outcomes=CapabilityText(new Json {{"subscription",new Json {{"provider",new Json {{"imageGeneration",true}}},{"observed",new Json {{"png",12},{"gif",5}}}}}});
            if (!outcomes.Contains("12") || !outcomes.Contains(Ui.T("暂无记录","No evidence yet"))) throw new Exception("Observation summary");
            var updated=json.Deserialize<Json>(PreferenceInput(defaults));
            if (Hub.Field(updated,"mode")!="auto" || Hub.Field(updated,"unitCents")!="7") throw new Exception("Preferences payload");
            numbers["unitCents"].Value=0;
            bool rejected=false;
            try { PreferenceInput(defaults); } catch(Hub.Failure) { rejected=true; }
            if (!rejected) throw new Exception("Missing cost guard");
            DisplaySettings(defaults);
            Switch(Settings);
            DisplayUpdate(new Json {{"available",false},{"version",AppVersion},{"installed",false}});
            if (applyUpdate.Enabled || !remove.Enabled) throw new Exception("Maintenance guard");
            Snap(dir,"settings");
            if (saveDesktop.Enabled || silentStart.Visible || !AutomaticUpdateDue() || language.SelectedIndex!=0 || theme.SelectedIndex!=0)
                throw new Exception("System defaults");
            autoStart.Checked=true;
            if (!silentStart.Visible || !saveDesktop.Enabled || AutomaticUpdateDue()) throw new Exception("Conditional silent launch");
            silentStart.Checked=true;
            theme.SelectedIndex=Ink.Dark ? 2 : 1;
            Snap(dir,"startup");
            ApplyTheme(!Ink.Dark);
            if (BackColor!=Ink.Surface || side.BackColor!=Ink.Navy || !silentStart.Checked || !saveDesktop.Enabled)
                throw new Exception("Live theme transition");
            ApplyTheme(!Ink.Dark);
            autoStart.Checked=false;
            if (silentStart.Visible || Hub.Flag(DesktopInput(),"silent")) throw new Exception("Hidden switch persisted");
            autoStart.Checked=true;
            autoUpdate.Checked=false;
            language.SelectedIndex=2;
            Json changed=DesktopInput();
            if (Hub.Field(changed,"language")!="zh" || !Hub.Flag(changed,"silent")) throw new Exception("Desktop override");
            bool mismatched=false;
            try { VerifySaved(changed,options); } catch (Hub.Failure) { mismatched=true; }
            if (!mismatched || !saveDesktop.Enabled || !silentStart.Checked) throw new Exception("Preserve unsaved controls");
            language.SelectedIndex=0;
            Hub.Fixture=delegate(string command,string input) {
                if (command=="desktop preferences") return options;
                if (command!="desktop save --stdin") throw new Exception("Unexpected save");
                return json.Deserialize<Json>(input);
            };
            try { SaveDesktop().GetAwaiter().GetResult(); }
            finally { Hub.Fixture=null; }
            if (AutomaticUpdateDue() || saveDesktop.Enabled || !silentStart.Visible || !silentStart.Checked) throw new Exception("Desktop reload");
            DisplayDesktop(options);
            // Exercise the same disabled-parent interval as a real update check and scan.
            var broken=SampleAgent("gemini","Gemini CLI",true,false,false);
            broken["repairable"]=true;
            Guard("fixture",delegate {
                DisplayUpdate(new Json {{"available",true},{"version","1.0.3"},{"installed",false}});
                DisplayTargets(new Json {{"targets",new [] {broken}}},new Json[0]);
                return Task.FromResult(true);
            }).GetAwaiter().GetResult();
            if (!applyUpdate.Enabled || !versionLine.Text.Contains(Ui.T("发现稳定版","1.0.3 available")) ||
                !fix.Enabled || !remove.Enabled || healthLine.ForeColor!=Ink.Error) throw new Exception("Disabled parent state");
            DisplayTargets(new Json {{"targets",list}},new Json[0]);
            Switch(Usage,true);
            var tasks=new [] {"running","paused","review","completed","cancelled"}.Select((s,i)=>new Json {
                {"state",s},{"id",new [] {"lanterns","postcards","picture-book","icons","clouds"}[i]},
                {"total",12},{"completed",i==3 ? 12 : 8},{"review",i==2 ? 2 : 0},{"uncertain",0},{"updatedAt",100-i}
            }).ToArray();
            DisplayTasks(new Json {{"tasks",tasks}});
            DisplayQuota(quota);
            if (track.Visible || taskRows.Controls.Count!=5 || !extra.Text.Contains("19") || !byAgent.Text.Contains("81")) throw new Exception("Activity details");
            Snap(dir,"tasks");
            ShowActivity(false);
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
            Ui.Language="zh";
            if (!Ui.Chinese) throw new Exception("Forced Chinese");
            Ui.Language="en";
            if (Ui.Chinese) throw new Exception("Forced English");
            Ui.Language="system";
            HubForm.CheckLaunch();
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
            foreach (bool dark in new [] {false,true})
            {
                System.Threading.Thread.CurrentThread.CurrentUICulture = CultureInfo.GetCultureInfo(locale);
                Ink.Dark=Ink.IsDark(dark ? "dark" : "light");
                if (Ink.Dark!=dark) throw new Exception("Appearance override");
                string dir=Path.Combine(path,locale,dpi.ToString(CultureInfo.InvariantCulture)+(dark ? "-dark" : ""));
                Directory.CreateDirectory(dir);
                using (var form=new HubForm(dpi/100f))
                {
                    form.RunChecks(dir);
                    if (!dark && dpi == 100 && locale == "en-US")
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
