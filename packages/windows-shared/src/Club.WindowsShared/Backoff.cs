namespace Club.WindowsShared;

/// <summary>
/// Waits that double up to a limit, each picked at random from the upper half, so that 200 PCs that
/// lost the server together do not come back together. Not thread safe.
/// </summary>
public sealed class Backoff
{
    private readonly TimeSpan _first;
    private readonly TimeSpan _max;
    private readonly Random _random;
    private int _attempts;

    public Backoff(TimeSpan first, TimeSpan max)
        : this(first, max, Random.Shared)
    {
    }

    internal Backoff(TimeSpan first, TimeSpan max, Random random)
    {
        _first = first;
        _max = max;
        _random = random;
    }

    public void Reset() => _attempts = 0;

    /// <param name="limit">A lower limit for this wait than the usual one.</param>
    public TimeSpan Next(TimeSpan? limit = null)
    {
        var ceiling = _first * Math.Pow(2, Math.Min(_attempts++, 30));
        var max = limit ?? _max;
        ceiling = ceiling < max ? ceiling : max;
        return ceiling * (0.5 + _random.NextDouble() / 2);
    }
}
