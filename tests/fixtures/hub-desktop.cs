// Exercise local scanning and allow-listed archive export through the production GUI's pipe.
// The caller copies this harness, the manager and both CLIs into a temporary directory.
using System;
using System.IO;
using System.Linq;
using System.IO.Compression;
using System.Reflection;
using System.Threading.Tasks;
using Json = System.Collections.Generic.Dictionary<string,object>;

class DesktopInterop
{
    const BindingFlags Methods = BindingFlags.Static | BindingFlags.NonPublic;
    static int Main()
    {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        foreach (string key in new[] { "USERPROFILE", "HOME", "CODEX_HOME", "APPDATA", "LOCALAPPDATA",
            "XDG_CONFIG_HOME", "XDG_DATA_HOME", "PROGRAMDATA", "ProgramFiles", "ProgramFiles(x86)" })
            Environment.SetEnvironmentVariable(key, root);
        Environment.SetEnvironmentVariable("PATH", root);
        Environment.SetEnvironmentVariable("CODEX_BIN", Path.Combine(root,"mock.exe"));
        string[] protectedDirs = {".agents", ".local", ".claude", ".config"};
        bool[] present = protectedDirs.Select(dir => Directory.Exists(Path.Combine(root,dir))).ToArray();
        string[] before = Directory.GetFiles(root, "*", SearchOption.AllDirectories).OrderBy(p => p).ToArray();

        Type hub = Assembly.LoadFrom(Path.Combine(root,"GPT-Image-Hub-Desktop.exe")).GetType("GptImageHub.Hub",true);
        var task = (Task<Json>)hub.GetMethod("Call",Methods).Invoke(null,new object[]{"agents scan",null,true});
        Json scan = task.GetAwaiter().GetResult();
        if (!(scan["managed"] is bool)) return 1;
        var targets = (Json[])hub.GetMethod("Rows",Methods).Invoke(null,new object[]{scan,"targets"});
        if (targets.Any(t => (string)t["id"] == "chatgpt") ||
            !targets.Any(t => (string)t["id"] == "codex" && !(bool)t["enabled"] && !(bool)t["installed"]) ||
            !targets.Any(t => (string)t["id"] == "opencode"))
            return 2;
        foreach (var t in targets)
        {
            if (String.IsNullOrWhiteSpace((string)t["name"])) return 3;
            if (!new [] {"detected","installed","canInstall","update"}.All(k => t[k] is bool)) return 4;
            var eligible = (bool)hub.GetMethod("Eligible",Methods).Invoke(null,new object[]{t});
            if (eligible && (!(bool)t["detected"] || !(bool)t["canInstall"])) return 5;
        }
        if (!before.SequenceEqual(Directory.GetFiles(root, "*", SearchOption.AllDirectories).OrderBy(p => p))) return 6;
        if (!present.SequenceEqual(protectedDirs.Select(dir => Directory.Exists(Path.Combine(root,dir))))) return 7;
        var folder=Directory.CreateDirectory(Path.Combine(root,"skill-export")).FullName;
        string cmd="skill export --dir " + (string)hub.GetMethod("QuoteDirectory",Methods).Invoke(null,new object[]{folder});
        ((Task<Json>)hub.GetMethod("Call",Methods).Invoke(null,new object[]{cmd,null,true})).GetAwaiter().GetResult();
        File.WriteAllText(Path.Combine(folder,"gpt-image-hub","unrelated.txt"),"unrelated");
        hub.GetMethod("Archive",Methods).Invoke(null,new object[]{folder});
        using (var file=File.OpenRead(Path.Combine(folder,"gpt-image-hub.zip")))
        using (var zip=new ZipArchive(file,ZipArchiveMode.Read))
        {
            if (zip.Entries.Count!=6 || zip.GetEntry("gpt-image-hub/SKILL.md")==null ||
                zip.GetEntry("gpt-image-hub/bin/gpt-image-hub.exe")==null ||
                zip.Entries.Any(e=>e.FullName.Contains("unrelated"))) return 8;
        }
        try { hub.GetMethod("Archive",Methods).Invoke(null,new object[]{folder});return 9; }
        catch (TargetInvocationException err) { if (!(err.InnerException is IOException)) throw; }
        return 0;
    }
}
