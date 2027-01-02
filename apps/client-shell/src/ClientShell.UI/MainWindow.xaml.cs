using System.ComponentModel;
using System.Globalization;
using System.Windows;
using ClientShell.Core;
using ClientShell.Ipc;

namespace ClientShell.UI;

/// <summary>Draws what <see cref="ShellModel"/> says.</summary>
public partial class MainWindow : Window
{
    private static readonly TimeSpan PollEvery = TimeSpan.FromSeconds(1);

    private readonly ShellModel _model;
    private readonly ScreenCover _cover;
    private readonly CancellationTokenSource _closing = new();
    private ShellScreen? _shown;
    private bool _mayClose;

    internal MainWindow(PipeClient client, bool startedByService, bool lockOn, bool administrator = false)
    {
        InitializeComponent();
        _model = new ShellModel(
            // Off the window's thread: connecting can block for a moment.
            (request, timeout, token) => Task.Run(() => client.RequestAsync(request, timeout, token), token),
            startedByService,
            TimeProvider.System,
            lockOn,
            administrator);
        _cover = new ScreenCover(this, Host);
        _model.Changed += Render;

        Title = Strings.Get("WindowTitle");
        UsernameLabel.Text = Strings.Get("Username");
        PasswordLabel.Text = Strings.Get("Password");
        SignIn.Content = Strings.Get("SignIn");
        Guest.Content = Strings.Get("Guest");
        CurrentLabel.Text = Strings.Get("CurrentPassword");
        NewLabel.Text = Strings.Get("NewPassword");
        AgainLabel.Text = Strings.Get("RepeatPassword");
        Save.Content = Strings.Get("SavePassword");
        Back.Content = Strings.Get("Back");
        TimeLabel.Text = Strings.Get("TimeUsed");
        EndSession.Content = Strings.Get("EndSession");
        MessageTitle.Text = Strings.Get("MessageTitle");
        MessageClose.Content = Strings.Get("MessageClose");
        Staff.Content = Strings.Get("Staff");
        CodeLabel.Text = Strings.Get("Code");
        StaffUnlock.Content = Strings.Get("UnlockStaff");
        RecoveryUnlock.Content = Strings.Get("UnlockRecovery");
        CodeBack.Content = Strings.Get("Back");
        LockAgain.Content = Strings.Get("LockAgain");

        Staff.Click += (_, _) => _model.EnterCode();
        CodeBack.Click += (_, _) => _model.CancelCode();
        StaffUnlock.Click += async (_, _) => await UnlockAsync(recovery: false);
        RecoveryUnlock.Click += async (_, _) => await UnlockAsync(recovery: true);
        LockAgain.Click += async (_, _) => await _model.LockAgainAsync(_closing.Token);

        SignIn.Click += async (_, _) =>
        {
            var password = Password.Password;
            Password.Clear();
            await _model.SignInAsync(Username.Text, password, _closing.Token);
        };
        Guest.Click += async (_, _) => await _model.GuestAsync(_closing.Token);
        Save.Click += async (_, _) =>
        {
            var (current, next, again) = (Current.Password, Next.Password, Again.Password);
            ClearPasswords();
            await _model.ChangePasswordAsync(current, next, again, _closing.Token);
        };
        Back.Click += (_, _) => _model.CancelPasswordChange();
        EndSession.Click += async (_, _) => await _model.SignOutAsync(_closing.Token);
        MessageClose.Click += (_, _) => _model.DismissMessage();

        Render();
        Loaded += async (_, _) =>
        {
            // Again now that the window is shown: showing it places it anew.
            Render();
            await PollUntilClosedAsync(_closing.Token);
        };
        Closed += (_, _) => _closing.Cancel();
    }

    private async Task UnlockAsync(bool recovery)
    {
        var code = Code.Password;
        Code.Clear();
        await _model.UnlockAsync(code, recovery, _closing.Token);
    }

    /// <summary>Windows is signing out or shutting down.</summary>
    internal void AllowClose() => _mayClose = true;

    // Alt+F4 does not uncover the screen. No keys are caught.
    protected override void OnClosing(CancelEventArgs e)
    {
        ArgumentNullException.ThrowIfNull(e);
        e.Cancel = _cover.Covering && !_mayClose;
        base.OnClosing(e);
    }

    // The loop runs on the window's thread: a hung window stops asking, and the service ends it.
    private async Task PollUntilClosedAsync(CancellationToken closing)
    {
        try
        {
            while (true)
            {
                await _model.PollAsync(closing);
                await Task.Delay(PollEvery, closing);
            }
        }
        catch (OperationCanceledException) when (closing.IsCancellationRequested)
        {
        }
    }

    private void Render()
    {
        var screen = _model.Screen;
        if (screen != _shown)
        {
            // Nothing typed is left for the next person.
            _shown = screen;
            Username.Clear();
            ClearPasswords();
        }
        _cover.Set(_model.Cover);
        _cover.Front(_model.MessageId);

        Heading.Text = Strings.Get("Screen" + screen);
        Show(Status, Status.Text = StatusText(screen));
        SignInPanel.Visibility = Visible(screen == ShellScreen.SignIn && !_model.EnteringCode);
        NewPasswordPanel.Visibility = Visible(screen == ShellScreen.NewPassword && !_model.EnteringCode);
        CodePanel.Visibility = Visible(_model.EnteringCode);
        if (!_model.EnteringCode)
        {
            Code.Clear();
        }
        Staff.Visibility = Visible(_model.ShowStaff);
        LockAgain.Visibility = Visible(_model.ShowLockAgain);
        Show(Trial, Trial.Text = TrialText());
        SessionPanel.Visibility = Visible(screen == ShellScreen.Session);
        Guest.Visibility = Visible(_model.ShowGuest);
        Customer.Text = _model.DisplayName ?? "";
        TimeUsed.Text = _model.TimeUsed ?? "";
        MessageText.Text = _model.Message ?? "";
        MessagePanel.Visibility = Visible(_model.Message is not null);
        SignIn.IsEnabled = Guest.IsEnabled = Save.IsEnabled = EndSession.IsEnabled = !_model.Busy;
        StaffUnlock.IsEnabled = RecoveryUnlock.IsEnabled = LockAgain.IsEnabled = !_model.Busy;
        Show(Error, Error.Text = _model.Error is { } key ? Strings.Get(key) : "");
    }

    private string TrialText() => _model.TrialReleaseSeconds switch
    {
        null => "",
        0 => Strings.Get("TrialReleased"),
        { } seconds => string.Format(
            CultureInfo.CurrentUICulture, Strings.Get("TrialReleaseIn"), $"{seconds / 60}:{seconds % 60:00}"),
    };

    private string StatusText(ShellScreen screen) => screen switch
    {
        ShellScreen.StaffMode => Strings.Get("StaffModeHint"),
        ShellScreen.NoService => Strings.Get("State" + (_model.Link ?? ServiceLinkState.Unavailable)),
        ShellScreen.Refused => string.Join(
            Environment.NewLine,
            Strings.Get("Refused" + (_model.Refusal ?? RefusalReason.Blocked)),
            _model.MacAddress is { } mac ? $"{Strings.Get("MacAddress")} {mac}" : ""),
        ShellScreen.Session when _model.ServerLost => Strings.Get("ServerLost"),
        _ => _model.Busy ? Strings.Get("PleaseWait") : "",
    };

    private void ClearPasswords()
    {
        Password.Clear();
        Current.Clear();
        Next.Clear();
        Again.Clear();
    }

    private static Visibility Visible(bool visible) => visible ? Visibility.Visible : Visibility.Collapsed;

    private static void Show(UIElement element, string text) => element.Visibility = Visible(text.Length > 0);
}
