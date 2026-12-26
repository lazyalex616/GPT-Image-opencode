// Exercise the production desktop executable's pipe and preflight checks without
// showing a form, reading credentials or calling a real provider.
using System;
using System.IO;
using System.Reflection;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Json = System.Collections.Generic.Dictionary<string,object>;

class DesktopInterop {
    const BindingFlags Methods = BindingFlags.Static | BindingFlags.NonPublic;
    static readonly Type Hub = Assembly.LoadFrom(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,
        "GPT-Image-Hub-Desktop.exe")).GetType("GptImageHub.Hub", true);
    static Json Call(string command, string input) {
        var task = (Task<Json>)Hub.GetMethod("Call", Methods).Invoke(null, new object[]{command,input,true});
        return task.GetAwaiter().GetResult();
    }
    static bool Matches(Json plan, Json job, string format) {
        return (bool)Hub.GetMethod("PlanMatches", Methods).Invoke(null,new object[]{plan,job,format,1});
    }
    static int Main() {
        var json = new JavaScriptSerializer();
        var job = new Json {
            {"prompt","纸灯笼 🎐"},{"mode","auto"},{"images",new []{"reference-path.png"}},
            {"out","预检.webp"},{"size","3840x2160"},{"model","gpt-image-2.6-flare"}
        };
        Json plan = Call("plan --stdin",json.Serialize(job));
        if (!Matches(plan,job,"webp") || !(bool)plan["paid"] || (string)plan["route"]!="api") return 1;
        plan["paid"]=false;
        if (Matches(plan,job,"webp")) return 2;
        job.Remove("model");
        job.Remove("size");
        job["out"]="窗口.gif";
        job["frame_count"]=2;
        job["frame_duration_ms"]=100;
        var input=json.Serialize(job);
        plan = Call("plan --stdin",input);
        if (!Matches(plan,job,"gif") || (bool)plan["paid"]) return 3;
        var result = Call("generate --stdin",input);
        if (!(bool)result["satisfied"] || (bool)result["paid"] || !File.Exists((string)result["path"])) return 4;
        return 0;
    }
}
