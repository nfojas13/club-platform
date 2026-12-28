using System.Security.Principal;
using ClientShell.Core;
using ClientShell.Service;
using Club.Contracts;
using Club.WindowsShared;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClientShell.Tests;

public class ClientAgentTests
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static readonly string Key = new('A', 43);

    private static ServiceSettings Settings(params (string Key, string Value)[] values) => ServiceSettings.Read(
        new ConfigurationBuilder()
            .AddInMemoryCollection(values.ToDictionary(v => v.Key, v => (string?)v.Value))
            .Build(),
        WindowsIdentity.GetCurrent().User!);

    [Fact]
    public void Without_a_setup_code_there_is_no_device_connection_and_the_lock_is_off()
    {
        var settings = Settings();

        Assert.Null(settings.SetupCode);
        Assert.False(settings.LockByDefault);
    }

    [Fact]
    public void The_image_settings_are_read()
    {
        var settings = Settings(
            ("Server:SetupCode", $"CLUB1:club.test:{Key}"),
            ("Server:FixedAddress", "192.168.1.10"),
            ("Lock:Default", "on"));

        Assert.Equal("club.test", settings.SetupCode!.ServerName);
        Assert.Equal("192.168.1.10", settings.FixedAddress);
        Assert.True(settings.LockByDefault);
        Assert.DoesNotContain(Key, settings.ToString(), StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("Server:SetupCode", "CLUB1:club.test:short")]
    [InlineData("Server:FixedAddress", "https://club.test")]
    [InlineData("Lock:Default", "maybe")]
    public void A_bad_image_setting_stops_the_start(string key, string value) =>
        Assert.Throws<ArgumentException>(() => Settings((key, value)));

    private sealed class Clock : TimeProvider
    {
        private long _ticks = 1_000_000;

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public override long GetTimestamp() => _ticks;

        public void Pass(double seconds) => _ticks += (long)(seconds * TimeSpan.TicksPerSecond);
    }

    private static HostSeatStateData Seat(Guid sessionId) => new()
    {
        ServerTime = DateTimeOffset.UnixEpoch,
        Session = new SeatSession
        {
            SessionId = sessionId,
            CustomerKind = CustomerKind.Member,
            DisplayName = "Juan",
            StartedAt = DateTimeOffset.UnixEpoch,
        },
        StaffLocked = false,
        Maintenance = false,
    };

    [Fact]
    public void Only_a_sign_out_made_offline_is_marked_so()
    {
        var agent = new ClientAgent(
            new ClientStateMachine(true, TimeProvider.System), (_, _) => Task.CompletedTask, NullLogger.Instance);
        var online = Guid.NewGuid();
        var offline = Guid.NewGuid();
        agent.Connected();
        agent.SeatChanged(Seat(online));
        agent.SignOut();
        agent.SeatChanged(Seat(offline));
        agent.Disconnected();
        agent.SignOut();

        Assert.Null(agent.LogoutRequest(online).SignedOutOffline);
        Assert.True(agent.LogoutRequest(offline).SignedOutOffline);
        Assert.Equal(offline, agent.LogoutRequest(offline).SessionId);
    }

    [Fact]
    public async Task A_refused_report_waits_longer_each_time_and_does_not_block_the_others()
    {
        var clock = new Clock();
        var bad = Guid.NewGuid();
        var good = Guid.NewGuid();
        var tries = new List<Guid>();
        var machine = new ClientStateMachine(true, clock);
        var agent = new ClientAgent(
            machine,
            (id, _) =>
            {
                tries.Add(id);
                return id == bad ? throw new ServerRefusedException(409, "station_offline") : Task.CompletedTask;
            },
            NullLogger.Instance,
            clock);
        agent.Connected();
        foreach (var id in new[] { bad, good })
        {
            agent.SeatChanged(Seat(id));
            agent.SignOut();
        }

        await agent.TickAsync(Token);
        Assert.Equal([bad, good], tries);
        Assert.Equal([bad], machine.UnreportedSignOuts);
        // Refused is not unreachable.
        Assert.Null(agent.LogoutRequest(bad).SignedOutOffline);

        for (var second = 0; second < 300; second++)
        {
            clock.Pass(1);
            await agent.TickAsync(Token);
        }

        // Far fewer than one a second: at most one every 15 s once the waits have grown.
        Assert.InRange(tries.Count(id => id == bad), 8, 30);
    }

    [Fact]
    public async Task An_offline_sign_out_is_reported_after_reconnecting_and_only_then()
    {
        var clock = new Clock();
        var machine = new ClientStateMachine(lockByDefault: true, clock);
        var reported = new List<Guid>();
        var serverUp = false;
        var agent = new ClientAgent(
            machine,
            (id, _) =>
            {
                if (!serverUp)
                {
                    throw new HttpRequestException("down");
                }
                reported.Add(id);
                return Task.CompletedTask;
            },
            NullLogger.Instance,
            clock);
        var session = new SeatSession
        {
            SessionId = Guid.NewGuid(),
            CustomerKind = CustomerKind.Guest,
            DisplayName = "Guest",
            StartedAt = DateTimeOffset.UnixEpoch,
        };
        var state = new HostSeatStateData
        {
            ServerTime = DateTimeOffset.UnixEpoch,
            Session = session,
            StaffLocked = false,
            Maintenance = false,
        };
        agent.Connected();
        agent.SeatChanged(state);
        agent.Disconnected();

        agent.SignOut();
        Assert.True(agent.Snapshot().ScreenLocked);
        await agent.TickAsync(Token);
        Assert.Empty(reported);

        agent.Connected();
        agent.SeatChanged(state);
        await agent.TickAsync(Token);
        Assert.Empty(reported);
        Assert.True(agent.Snapshot().ScreenLocked);

        serverUp = true;
        clock.Pass(1);
        await agent.TickAsync(Token);
        await agent.TickAsync(Token);

        Assert.Equal([session.SessionId], reported);
        Assert.Empty(machine.UnreportedSignOuts);
    }

    [Theory]
    [InlineData(DeviceRefusal.Blocked, RefusalReason.Blocked)]
    [InlineData(DeviceRefusal.Removed, RefusalReason.Removed)]
    [InlineData(DeviceRefusal.OtherBranch, RefusalReason.OtherBranch)]
    [InlineData(DeviceRefusal.ClientTooOld, RefusalReason.ClientTooOld)]
    public void A_refusal_reaches_the_state(DeviceRefusal from, RefusalReason to)
    {
        var agent = new ClientAgent(
            new ClientStateMachine(true, TimeProvider.System), (_, _) => Task.CompletedTask, NullLogger.Instance);

        agent.Refused(from);

        Assert.Equal(to, agent.Snapshot().Refusal);
    }

    [Fact]
    public void Warnings_and_errors_are_buffered_for_the_server_without_exception_text()
    {
        var buffer = new HostLogBuffer(TimeProvider.System);
        using var factory = LoggerFactory.Create(builder => builder.AddProvider(new HostLogProvider(buffer)));
        var logger = factory.CreateLogger("test");

#pragma warning disable CA1848, CA2254 // Plain calls are enough in a test.
        logger.LogInformation("not sent");
        logger.LogWarning("The pipe name was taken.");
        logger.LogError(new InvalidOperationException("secret detail"), "It failed.");
#pragma warning restore CA1848, CA2254

        var entries = buffer.Take();
        Assert.Equal(
            ["The pipe name was taken.", "It failed. (InvalidOperationException)"], entries.Select(e => e.Message));
        Assert.Equal([HostLogLevel.Warning, HostLogLevel.Error], entries.Select(e => e.Level));
    }
}
