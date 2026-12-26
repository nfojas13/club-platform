namespace Club.WindowsShared;

/// <summary>What a call to GET /api/v1/status found.</summary>
public enum ServerStatusResult
{
    /// <summary>200 with the contract's body: the server can serve requests.</summary>
    Ok,

    /// <summary>503: the server is running but cannot serve requests now.</summary>
    NotReady,

    /// <summary>No answer: connection, name or certificate failure, or the time limit passed.</summary>
    Unreachable,

    /// <summary>Anything else: another status (redirects included), a body that does not match the contract, or one that is too large.</summary>
    UnexpectedAnswer,
}
