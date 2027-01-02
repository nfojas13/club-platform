// The only file of the client that makes a window cover the screen. A guard test lists what it sets.
// It changes nothing in Windows: no shell, registry, policy or keyboard (ADR 0026).
using System.Windows;

namespace ClientShell.UI;

/// <summary>Where a covering window and its content go.</summary>
/// <param name="Window">All monitors together.</param>
/// <param name="Content">The primary monitor, within the window: the form is not split over a bezel.</param>
internal readonly record struct CoverBounds(Rect Window, Rect Content)
{
    /// <param name="allScreens">The rectangle around every monitor. Its corner can be negative.</param>
    /// <param name="primary">The primary monitor, whose corner is 0,0.</param>
    public static CoverBounds For(Rect allScreens, Size primary) =>
        new(allScreens, new Rect(new Point(-allScreens.X, -allScreens.Y), primary));

    /// <summary>Whether a window at <paramref name="actual"/> is where it belongs.</summary>
    public bool IsAt(Rect actual) =>
        // Display scaling rounds to whole pixels.
        Math.Abs(actual.X - Window.X) < 1 && Math.Abs(actual.Y - Window.Y) < 1
        && Math.Abs(actual.Width - Window.Width) < 1 && Math.Abs(actual.Height - Window.Height) < 1;
}

/// <summary>Switches a window between covering everything and being an ordinary window.</summary>
internal sealed class ScreenCover(Window window, FrameworkElement content)
{
    private const double OrdinaryWidth = 480;
    private const double OrdinaryHeight = 560;

    private CoverBounds? _applied;
    private Guid? _fronted;
    private WindowState _before;

    public bool Covering => _applied is not null;

    /// <summary>Safe to call again and again: it also follows a change of monitors.</summary>
    public void Set(bool cover)
    {
        if (cover)
        {
            Cover(CoverBounds.For(
                new Rect(
                    SystemParameters.VirtualScreenLeft,
                    SystemParameters.VirtualScreenTop,
                    SystemParameters.VirtualScreenWidth,
                    SystemParameters.VirtualScreenHeight),
                new Size(SystemParameters.PrimaryScreenWidth, SystemParameters.PrimaryScreenHeight)));
        }
        else if (Covering)
        {
            Release();
        }
    }

    /// <summary>
    /// Keeps the window over other programs while there is a staff message, and puts it back as it was
    /// afterwards. Safe to call again and again, after <see cref="Set"/>.
    /// </summary>
    public void Front(Guid? message)
    {
        // A covering window is on top already, and stays as the lock needs it.
        if (Covering)
        {
            _fronted = null;
            return;
        }
        if (message is not { } id)
        {
            if (_fronted is not null)
            {
                _fronted = null;
                window.Topmost = false;
                window.WindowState = _before;
            }
            return;
        }
        if (_fronted is null)
        {
            _before = window.WindowState;
        }
        if (window.WindowState == WindowState.Minimized)
        {
            window.WindowState = WindowState.Normal;
        }
        // Again each time: a full-screen program can put itself above.
        window.Topmost = false;
        window.Topmost = true;
        if (_fronted != id)
        {
            _fronted = id;
            Activate();
        }
    }

    private void Cover(CoverBounds bounds)
    {
        // Minimised by Win+D or the like.
        if (window.WindowState != WindowState.Normal)
        {
            window.WindowState = WindowState.Normal;
            Activate();
        }
        var changed = _applied != bounds;
        _applied = bounds;
        if (changed)
        {
            window.WindowStyle = WindowStyle.None;
            window.ResizeMode = ResizeMode.NoResize;
            window.ShowInTaskbar = false;
            content.HorizontalAlignment = HorizontalAlignment.Left;
            content.VerticalAlignment = VerticalAlignment.Top;
            content.Margin = new Thickness(bounds.Content.X, bounds.Content.Y, 0, 0);
            content.Width = bounds.Content.Width;
            content.Height = bounds.Content.Height;
        }
        // Another program can move or resize the window, or put itself above it.
        if (changed || !bounds.IsAt(new Rect(window.Left, window.Top, window.ActualWidth, window.ActualHeight)))
        {
            // Off by one first: WPF does nothing when told the value it already holds.
            window.Left = bounds.Window.X + 1;
            window.Left = bounds.Window.X;
            window.Top = bounds.Window.Y + 1;
            window.Top = bounds.Window.Y;
            window.Width = bounds.Window.Width + 1;
            window.Width = bounds.Window.Width;
            window.Height = bounds.Window.Height + 1;
            window.Height = bounds.Window.Height;
        }
        window.Topmost = false;
        window.Topmost = true;
        if (changed)
        {
            Activate();
        }
    }

    // Before the window is shown there is nothing to bring forward: showing it does that.
    private void Activate()
    {
        if (window.IsLoaded)
        {
            window.Activate();
        }
    }

    private void Release()
    {
        _applied = null;
        content.ClearValue(FrameworkElement.HorizontalAlignmentProperty);
        content.ClearValue(FrameworkElement.VerticalAlignmentProperty);
        content.ClearValue(FrameworkElement.MarginProperty);
        content.ClearValue(FrameworkElement.WidthProperty);
        content.ClearValue(FrameworkElement.HeightProperty);
        window.Topmost = false;
        window.ShowInTaskbar = true;
        window.ResizeMode = ResizeMode.CanMinimize;
        window.WindowStyle = WindowStyle.SingleBorderWindow;
        window.Width = OrdinaryWidth;
        window.Height = OrdinaryHeight;
        window.Left = (SystemParameters.PrimaryScreenWidth - OrdinaryWidth) / 2;
        window.Top = (SystemParameters.PrimaryScreenHeight - OrdinaryHeight) / 2;
    }
}
