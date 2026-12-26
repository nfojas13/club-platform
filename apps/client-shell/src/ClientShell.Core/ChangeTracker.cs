namespace ClientShell.Core;

/// <summary>Remembers the last value, so that only changes are reported. Not thread safe.</summary>
public sealed class ChangeTracker<T>
    where T : struct
{
    private T? _last;

    /// <returns>True for the first value and for every value that differs from the one before.</returns>
    public bool Changed(T value)
    {
        if (_last is { } last && EqualityComparer<T>.Default.Equals(last, value))
        {
            return false;
        }
        _last = value;
        return true;
    }
}
