using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using ClientShell.Core;
using ClientShell.Ipc;
using Xunit;

namespace ClientShell.Tests;

public class PipeTests
{
    private static readonly SecurityIdentifier Me = WindowsIdentity.GetCurrent().User!;

    // A well-formed account SID that belongs to nobody on the test machine.
    private static readonly SecurityIdentifier Stranger = new("S-1-5-21-1111111111-2222222222-3333333333-1001");

    private readonly ConcurrentQueue<PipeRefusal> _refusals = new();

    private static string NewName() => "club-test-" + Guid.NewGuid().ToString("N");

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private PipeServer Start(string name, SecurityIdentifier? client = null, int connections = 2, int timeoutMs = 5000)
    {
        var server = new PipeServer(
            new PipeServerOptions
            {
                PipeName = name,
                ServiceAccount = Me,
                ClientAccount = client ?? Me,
                MaxConnections = connections,
                ExchangeTimeout = TimeSpan.FromMilliseconds(timeoutMs),
            },
            _refusals.Enqueue);
        server.Start();
        return server;
    }

    private static Task<ServiceLinkState> Ping(string name, SecurityIdentifier? service = null) =>
        new PipeClient(new PipeClientOptions { PipeName = name, ExpectedServiceAccount = service ?? Me })
            .PingAsync(Token);

    private static async Task<NamedPipeClientStream> ConnectRaw(string name)
    {
        var pipe = new NamedPipeClientStream(
            ".", name, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Identification);
        await pipe.ConnectAsync(5000, Token);
        return pipe;
    }

    /// <returns>True if the server closed the connection without sending anything.</returns>
    private static async Task<bool> ClosedWithoutAnswer(Stream pipe)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(Token);
        limit.CancelAfter(TimeSpan.FromSeconds(10));
        try
        {
            return await pipe.ReadAsync(new byte[64], limit.Token) == 0;
        }
        catch (IOException)
        {
            return true;
        }
    }

    [Fact]
    public async Task Ping_is_answered_again_and_again()
    {
        var name = NewName();
        await using var server = Start(name, connections: 1);

        for (var i = 0; i < 5; i++)
        {
            Assert.Equal(ServiceLinkState.Connected, await Ping(name));
        }
        Assert.Empty(_refusals);
    }

    [Fact]
    public async Task Another_user_gets_no_answer()
    {
        var name = NewName();
        await using var server = Start(name, client: Stranger);

        Assert.Equal(ServiceLinkState.Rejected, await Ping(name));
        Assert.Equal([PipeRefusal.OtherUser], _refusals);
    }

    [Fact]
    public async Task Clients_that_connect_and_leave_around_the_start_do_not_stop_the_server()
    {
        var name = NewName();
        using var enough = CancellationTokenSource.CreateLinkedTokenSource(Token);
        var clients = Enumerable.Range(0, 8).Select(_ => Task.Run(
            async () =>
            {
                while (!enough.IsCancellationRequested)
                {
                    try
                    {
                        await using var pipe = new NamedPipeClientStream(
                            ".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
                        await pipe.ConnectAsync(50, Token);
                    }
                    catch (Exception error) when (error is IOException or TimeoutException or UnauthorizedAccessException)
                    {
                        // Not listening yet, or busy.
                    }
                }
            },
            Token)).ToArray();

        await using var server = Start(name, connections: 4);
        await Task.Delay(TimeSpan.FromSeconds(3), Token);
        await enough.CancelAsync();
        await Task.WhenAll(clients);

        Assert.False(server.Completion.IsCompleted);
        Assert.Equal(ServiceLinkState.Connected, await Ping(name));
        Assert.DoesNotContain(PipeRefusal.Failed, _refusals);
    }

    [Fact]
    public async Task An_account_outside_the_access_list_cannot_open_the_pipe()
    {
        var name = NewName();
        var security = PipeServer.BuildSecurity(Stranger, Stranger);
        security.SetOwner(Me);
        await using var server = Create(name, security, first: true);

        Assert.Equal(ServiceLinkState.Rejected, await Ping(name));
    }

    [Fact]
    public async Task The_ui_account_cannot_create_further_instances()
    {
        var name = NewName();
        var security = PipeServer.BuildSecurity(serviceAccount: Stranger, clientAccount: Me);
        security.SetOwner(Me);
        await using var server = Create(name, security, first: true);

        Assert.Throws<UnauthorizedAccessException>(() => Create(name, security, first: false));
    }

    [Fact]
    public void The_access_list_names_only_the_two_accounts_and_denies_the_network()
    {
        var service = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
        var security = PipeServer.BuildSecurity(service, Stranger);
        var rules = security.GetAccessRules(true, true, typeof(SecurityIdentifier)).Cast<PipeAccessRule>().ToList();
        var network = new SecurityIdentifier(WellKnownSidType.NetworkSid, null);

        Assert.True(security.AreAccessRulesProtected);
        Assert.Equal(service, security.GetOwner(typeof(SecurityIdentifier)));
        Assert.Equal(3, rules.Count);
        Assert.Contains(rules, r => r.IdentityReference.Equals(network) && r.AccessControlType == AccessControlType.Deny);
        var ui = Assert.Single(rules, r => r.IdentityReference.Equals(Stranger));
        var forbidden = PipeAccessRights.CreateNewInstance
            | PipeAccessRights.ChangePermissions
            | PipeAccessRights.TakeOwnership
            | PipeAccessRights.Delete;
        Assert.Equal(default, ui.PipeAccessRights & forbidden);
    }

    [Theory]
    [InlineData(WellKnownSidType.WorldSid)]
    [InlineData(WellKnownSidType.BuiltinUsersSid)]
    [InlineData(WellKnownSidType.AuthenticatedUserSid)]
    [InlineData(WellKnownSidType.AnonymousSid)]
    public void A_group_cannot_be_the_ui_account(WellKnownSidType group) =>
        Assert.Throws<ArgumentException>(() => new PipeServer(new PipeServerOptions
        {
            ServiceAccount = Me,
            ClientAccount = new SecurityIdentifier(group, null),
        }));

    [Fact]
    public async Task A_name_that_is_already_taken_is_noticed()
    {
        var name = NewName();
        await using var squatter = new NamedPipeServerStream(name, PipeDirection.InOut, 10);

        Assert.Throws<UnauthorizedAccessException>(() => Start(name));
    }

    [Fact]
    public async Task The_client_sends_nothing_to_a_pipe_with_another_owner()
    {
        var name = NewName();
        await using var server = Start(name);

        Assert.Equal(ServiceLinkState.Untrusted, await Ping(name, service: Stranger));
        await WaitForRefusals(1);
        Assert.Equal([PipeRefusal.Disconnected], _refusals);
    }

    [Fact]
    public async Task No_service_is_reported_as_unavailable() =>
        Assert.Equal(ServiceLinkState.Unavailable, await Ping(NewName()));

    [Fact]
    public async Task An_oversized_message_is_refused_and_the_server_goes_on()
    {
        var name = NewName();
        await using var server = Start(name, connections: 1);
        await using (var pipe = await ConnectRaw(name))
        {
            var header = new byte[4];
            BinaryPrimitives.WriteUInt32LittleEndian(header, PipeProtocol.MaxMessageBytes + 1);
            await pipe.WriteAsync(header, Token);
            Assert.True(await ClosedWithoutAnswer(pipe));
        }

        Assert.Equal(ServiceLinkState.Connected, await Ping(name));
        Assert.Equal([PipeRefusal.Oversized], _refusals);
    }

    [Fact]
    public async Task An_unknown_message_is_refused()
    {
        var name = NewName();
        await using var server = Start(name);
        await using var pipe = await ConnectRaw(name);
        var body = Encoding.UTF8.GetBytes($$"""{"v":1,"type":"unlock","id":"{{Guid.NewGuid()}}"}""");

        await Framing.WriteAsync(pipe, body, Token);

        Assert.True(await ClosedWithoutAnswer(pipe));
        await WaitForRefusals(1);
        Assert.Equal([PipeRefusal.UnknownType], _refusals);
    }

    [Fact]
    public async Task Silent_and_vanishing_clients_do_not_wedge_the_server()
    {
        var name = NewName();
        await using var server = Start(name, connections: 1, timeoutMs: 300);
        for (var i = 0; i < 3; i++)
        {
            await (await ConnectRaw(name)).DisposeAsync();
        }

        await using var silent = await ConnectRaw(name);
        Assert.True(await ClosedWithoutAnswer(silent));
        Assert.Contains(PipeRefusal.TimedOut, _refusals);

        Assert.Equal(ServiceLinkState.Connected, await Ping(name));
    }

    private static NamedPipeServerStream Create(string name, PipeSecurity security, bool first) =>
        NamedPipeServerStreamAcl.Create(
            name,
            PipeDirection.InOut,
            4,
            PipeTransmissionMode.Byte,
            first ? PipeOptions.Asynchronous | PipeOptions.FirstPipeInstance : PipeOptions.Asynchronous,
            0,
            0,
            security);

    private async Task WaitForRefusals(int count)
    {
        for (var i = 0; i < 200 && _refusals.Count < count; i++)
        {
            await Task.Delay(25, Token);
        }
    }
}
