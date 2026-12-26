using System.Globalization;
using System.Resources;

namespace ClientShell.UI;

/// <summary>All text the UI shows. English is the fallback; Filipino is in Strings.fil.resx.</summary>
internal static class Strings
{
    internal static ResourceManager Resources { get; } =
        new("ClientShell.UI.Resources.Strings", typeof(Strings).Assembly);

    public static string Get(string name) =>
        Resources.GetString(name, CultureInfo.CurrentUICulture)
        ?? throw new MissingManifestResourceException(name);
}
