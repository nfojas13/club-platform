using System.Windows;
using ClientShell.Core;
using ClientShell.Ipc;

namespace ClientShell.UI;

/// <summary>A plain window that shows the result of the ping. It locks and changes nothing.</summary>
public partial class MainWindow : Window
{
    private readonly PipeClient _client;
    private readonly CancellationTokenSource _closing = new();

    internal MainWindow(PipeClient client)
    {
        InitializeComponent();
        _client = client;
        Title = Strings.Get("WindowTitle");
        Heading.Text = Strings.Get("Heading");
        Status.Text = Strings.Get("Checking");
        Loaded += async (_, _) => await PingUntilClosedAsync(_closing.Token);
        Closed += (_, _) => _closing.Cancel();
    }

    private async Task PingUntilClosedAsync(CancellationToken closing)
    {
        try
        {
            while (true)
            {
                var state = await PingAsync(closing);
                Status.Text = Strings.Get("State" + state);
                await Task.Delay(RetrySchedule.DelayAfter(state), closing);
            }
        }
        catch (OperationCanceledException) when (closing.IsCancellationRequested)
        {
        }
    }

    private async Task<ServiceLinkState> PingAsync(CancellationToken closing)
    {
        try
        {
            // Off the window's thread: connecting can block for a moment.
            return await Task.Run(() => _client.PingAsync(closing), closing);
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            // The window must stay open and keep trying whatever happens on the pipe.
            return ServiceLinkState.Rejected;
        }
    }
}
