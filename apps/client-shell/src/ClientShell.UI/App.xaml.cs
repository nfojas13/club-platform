using System.Globalization;
using System.Security.Principal;
using System.Windows;
using ClientShell.Ipc;

namespace ClientShell.UI;

public partial class App : Application
{
#if DEBUG
    private const bool AllowDevelopmentOverrides = true;
#else
    private const bool AllowDevelopmentOverrides = false;
#endif

    private void OnStartup(object sender, StartupEventArgs e)
    {
        UiSettings settings;
        bool administrator;
        try
        {
            using var identity = WindowsIdentity.GetCurrent();
            administrator = UiSettings.IsAdministrator(identity.Claims);
            settings = UiSettings.Read(
                Environment.GetEnvironmentVariable, identity.User!, AllowDevelopmentOverrides);
            // Programs started from the window must not inherit them.
            Environment.SetEnvironmentVariable(UiSettings.NonceVariable, null);
            Environment.SetEnvironmentVariable(UiSettings.LockVariable, null);
        }
        catch (ArgumentException)
        {
            MessageBox.Show(Strings.Get("InvalidSettings"), Strings.Get("WindowTitle"));
            Shutdown(1);
            return;
        }

        if (settings.Culture is { } culture)
        {
            CultureInfo.CurrentUICulture = culture;
            CultureInfo.DefaultThreadCurrentUICulture = culture;
        }
        var window = new MainWindow(
            new PipeClient(settings.Pipe), settings.Pipe.Nonce is not null, settings.LockOn, administrator);
        SessionEnding += (_, _) => window.AllowClose();
        window.Show();
    }
}
