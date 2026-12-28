using System.Text.RegularExpressions;
using ClientShell.Core;
using Club.Contracts;
using Club.WindowsShared;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace ClientShell.Service;

/// <summary>Runs this PC's connection to the server, when the image has a setup code.</summary>
internal sealed partial class DeviceConnectionService(
    ServiceSettings settings,
    HostLogBuffer problems,
    ILogger<DeviceConnectionService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (settings.SetupCode is not { } code)
        {
            return;
        }
        await Task.Yield();

        var (bootId, stable) = BootId.Read();
        if (!stable)
        {
            LogUnstableBootId(logger);
        }
        var name = Environment.MachineName;
        var version = typeof(DeviceConnectionService).Assembly.GetName().Version!.ToString(3);
        var options = new DeviceOptions(
            local => NetworkAdapters.MacFor(local, NetworkAdapters.OfThisComputer()),
            bootId,
            version,
            ComputerName().IsMatch(name) ? name : null);

        DeviceConnection? connection = null;
        ClientAgent? agent = null;
        agent = new ClientAgent(
            new ClientStateMachine(settings.LockByDefault, TimeProvider.System),
            (sessionId, token) => connection!.CallAsync<object?>(
                HttpMethod.Post, "client/logout", agent!.LogoutRequest(sessionId), token),
            logger);
        using (connection = new DeviceConnection(
            new ServerFinder(code, settings.FixedAddress), options, agent, problems, TimeProvider.System))
        {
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

    [LoggerMessage(
        Level = LogLevel.Warning,
        Message = "The boot time cannot be read by this account, so a restart of the service ends the session.")]
    private static partial void LogUnstableBootId(ILogger logger);
}
