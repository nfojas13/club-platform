namespace Companion.LocalUi;

/// <summary>What the page says about the server.</summary>
public enum ServerState
{
    NotConfigured,
    Checking,
    Ok,
    NotReady,
    Unreachable,
    UnexpectedAnswer,
}

/// <summary>The latest answer about the server, written by the service and read by the page.</summary>
public sealed class ServerStatusBoard
{
    private volatile int _state = (int)ServerState.NotConfigured;

    public ServerState State
    {
        get => (ServerState)_state;
        set => _state = (int)value;
    }
}
