namespace ClientShell.Service;

/// <summary>Builds the environment of the window from that of its account.</summary>
internal static class ChildEnvironment
{
    public const string NonceVariable = "CLUBSHELL_LAUNCH_NONCE";

    public const string LockVariable = "CLUBSHELL_LAUNCH_LOCK";

    // The account can set these. They would load other code into the window, point it at another
    // runtime, or pretend to come from the service.
    private static readonly string[] Removed = ["DOTNET_", "CORECLR_", "COR_", "COMPlus_", "CLUBSHELL_"];

    // The installer may set the window's language for the whole machine. Only the service's own value
    // counts: the account's could be anything.
    private const string Culture = "CLUBSHELL_UI_CULTURE";

    // Where Windows and its programs are. The account can override these for its own processes.
    private static readonly string[] Machine =
        ["windir", "SystemRoot", "SystemDrive", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"];

    /// <param name="account">The environment of the window's account, which that account controls.</param>
    /// <param name="added">What the service adds.</param>
    /// <param name="service">Reads the service's own environment.</param>
    public static SortedDictionary<string, string> Build(
        IEnumerable<KeyValuePair<string, string>> account,
        IReadOnlyDictionary<string, string> added,
        Func<string, string?>? service = null)
    {
        service ??= Environment.GetEnvironmentVariable;
        var result = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (name, value) in account)
        {
            if (!Removed.Any(prefix => name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)))
            {
                result[name] = value;
            }
        }
        foreach (var name in Machine)
        {
            result.Remove(name);
            if (service(name) is { } own)
            {
                result[name] = own;
            }
        }
        if (service(Culture) is { } culture)
        {
            result[Culture] = culture;
        }
        foreach (var (name, value) in added)
        {
            result[name] = value;
        }
        return result;
    }

    /// <summary>The form Windows takes: <c>name=value</c> strings, each ended by a zero, then one more.</summary>
    public static char[] Block(SortedDictionary<string, string> variables) =>
        (string.Concat(variables.Select(v => $"{v.Key}={v.Value}\0")) + "\0").ToCharArray();
}
