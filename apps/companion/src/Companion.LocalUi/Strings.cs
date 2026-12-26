using System.Globalization;
using System.Resources;

namespace Companion.LocalUi;

/// <summary>All text the page shows. English is the fallback; Filipino is in Strings.fil.resx.</summary>
internal static class Strings
{
    internal static ResourceManager Resources { get; } =
        new("Companion.LocalUi.Resources.Strings", typeof(Strings).Assembly);

    public static string Get(string name, CultureInfo culture) =>
        Resources.GetString(name, culture) ?? throw new MissingManifestResourceException(name);
}
