namespace ClientShell.Core;

/// <summary>What the UI knows about its link to the local service.</summary>
public enum ServiceLinkState
{
    /// <summary>The service answered the ping.</summary>
    Connected,

    /// <summary>No service is listening, or all its connections are busy.</summary>
    Unavailable,

    /// <summary>The pipe is not owned by the expected service account. Nothing was sent.</summary>
    Untrusted,

    /// <summary>The service refused this user or closed the connection without answering.</summary>
    Rejected,

    /// <summary>The answer was not a valid reply to the ping.</summary>
    BadAnswer,
}
