namespace ClientShell.Service;

/// <summary>
/// Lets one warning of a kind through in each interval and counts the rest, so that a program that
/// keeps being refused cannot fill the log or the warnings sent to the server. Thread safe.
/// </summary>
internal sealed class Throttle(TimeProvider time, TimeSpan interval)
{
    private readonly Dictionary<string, (long At, int Held)> _kinds = [];
    private readonly Lock _gate = new();

    /// <param name="kind">From a fixed set: an entry is kept for each.</param>
    /// <param name="held">How many of this kind were not let through since the last one.</param>
    public bool Allow(string kind, out int held)
    {
        lock (_gate)
        {
            held = 0;
            if (_kinds.TryGetValue(kind, out var last))
            {
                if (time.GetElapsedTime(last.At) < interval)
                {
                    _kinds[kind] = (last.At, last.Held + 1);
                    return false;
                }
                held = last.Held;
            }
            _kinds[kind] = (time.GetTimestamp(), 0);
            return true;
        }
    }
}
