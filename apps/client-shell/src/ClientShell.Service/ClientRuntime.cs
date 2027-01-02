using ClientShell.Core;
using Club.WindowsShared;
using Microsoft.Extensions.Logging;

namespace ClientShell.Service;

/// <summary>
/// What the connection to the server and the pipe share. There is exactly one for the life of the
/// process, and it must stay so: the state machine inside is the only memory of who signed out here
/// and has not been reported. That memory and the boot id (ADR 0024) live and die together. A new
/// process has a new boot id, so the server ends the old session. A new state machine inside a running
/// process would forget the sign-out but keep the boot id, and the server would give the session back.
/// </summary>
internal sealed class ClientRuntime
{
    private readonly Func<string, object?, CancellationToken, Task>? _post;
    private volatile DeviceConnection? _connection;

    public ClientRuntime(ServiceSettings settings, ILogger<ClientRuntime> logger, IPowerControl? power = null)
    {
        Agent = new ClientAgent(
            new ClientStateMachine(settings.LockByDefault, TimeProvider.System),
            (sessionId, token) => PostAsync("client/logout", Agent!.LogoutRequest(sessionId), token),
            logger,
            reportResult: (commandId, outcome) =>
                _connection?.SendCommandResultAsync(commandId, outcome) ?? Task.CompletedTask,
            power: power);
        Recovery = new RecoveryCodeCheck(settings.RecoveryHash, TimeProvider.System);
    }

    /// <summary>For tests: a made-up server.</summary>
    internal ClientRuntime(
        ClientAgent agent, Func<string, object?, CancellationToken, Task> post, RecoveryCodeCheck? recovery = null)
    {
        Agent = agent;
        _post = post;
        Recovery = recovery ?? new RecoveryCodeCheck(null, TimeProvider.System);
    }

    public ClientAgent Agent { get; }

    public RecoveryCodeCheck Recovery { get; }

    public void Attach(DeviceConnection connection) => _connection = connection;

    /// <summary>A device route of the contract, with this PC's token.</summary>
    /// <exception cref="ServerRefusedException">The server said no.</exception>
    /// <exception cref="HttpRequestException">There is no server.</exception>
    public Task PostAsync(string path, object? body, CancellationToken cancellationToken) =>
        _post is not null ? _post(path, body, cancellationToken)
        : _connection?.CallAsync<object?>(HttpMethod.Post, path, body, cancellationToken)
            ?? Task.FromException(new HttpRequestException("Not connected to the server."));
}
