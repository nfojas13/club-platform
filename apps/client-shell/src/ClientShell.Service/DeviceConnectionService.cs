using System.Text.RegularExpressions;
using Club.WindowsShared;
using Microsoft.Extensions.Hosting;

namespace ClientShell.Service;

/// <summary>Runs this PC's connection to the server, when the image has a setup code.</summary>
internal sealed partial class DeviceConnectionService(
    ServiceSettings settings,
    HostLogBuffer problems,
    ClientRuntime runtime) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (settings.SetupCode is not { } code)
        {
            return;
        }
        await Task.Yield();

        var name = Environment.MachineName;
        var version = typeof(DeviceConnectionService).Assembly.GetName().Version!.ToString(3);
        var agent = runtime.Agent;
        var options = new DeviceOptions(
            local =>
            {
                var mac = NetworkAdapters.MacFor(local, NetworkAdapters.OfThisComputer());
                agent.NoteMacAddress(mac);
                return mac;
            },
            BootId.Current,
            version,
            ComputerName().IsMatch(name) ? name : null);

        using (var connection = new DeviceConnection(
            new ServerFinder(code, settings.FixedAddress), options, agent, problems, TimeProvider.System))
        {
            runtime.Attach(connection);
            // So that 200 PCs switched on together do not all ask in the same instant.
            await Task.Delay(TimeSpan.FromMilliseconds(Random.Shared.Next(2000)), stoppingToken);
            var running = connection.RunAsync(stoppingToken);
            using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
            try
            {
                while (await timer.WaitForNextTickAsync(stoppingToken))
                {
                    await agent.TickAsync(stoppingToken);
                }
            }
            finally
            {
                await running;
            }
        }
    }

    [GeneratedRegex(@"\A[A-Za-z0-9._-]{1,63}\z")]
    private static partial Regex ComputerName();
}
