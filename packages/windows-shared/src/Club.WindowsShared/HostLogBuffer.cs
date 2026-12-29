using System.Text.RegularExpressions;
using Club.Contracts;

namespace Club.WindowsShared;

/// <summary>
/// The last warnings and errors, in memory until they are sent to the server: a diskless PC keeps no
/// log file. Thread safe.
/// </summary>
public sealed partial class HostLogBuffer
{
    public const int Capacity = 50;
    public const int MaxEntriesPerMessage = 10;
    public const int MaxMessageLength = 500;

    private readonly TimeProvider _time;
    private readonly LinkedList<Entry> _entries = new();

    public HostLogBuffer(TimeProvider time) => _time = time;

    public void Add(HostLogLevel level, string message)
    {
        ArgumentNullException.ThrowIfNull(message);
        message = Clean(message);
        if (message.Length == 0)
        {
            return;
        }
        lock (_entries)
        {
            // A problem that repeats while offline must not push every other one out.
            if (_entries.Any(entry => entry.Message == message))
            {
                return;
            }
            _entries.AddLast(new Entry(level, message, _time.GetTimestamp()));
            if (_entries.Count > Capacity)
            {
                _entries.RemoveFirst();
            }
        }
    }

    /// <returns>Up to <see cref="MaxEntriesPerMessage"/> of the oldest entries, which leave the buffer.</returns>
    public IReadOnlyList<HostLogEntryInput> Take()
    {
        lock (_entries)
        {
            var batch = Peek();
            Remove(batch);
            return batch.Entries;
        }
    }

    /// <summary>The oldest entries, which stay until <see cref="Remove"/> says that they were sent.</summary>
    internal Batch Peek()
    {
        lock (_entries)
        {
            var taken = _entries.Take(MaxEntriesPerMessage).ToList();
            return new Batch(
                [.. taken.Select(entry => new HostLogEntryInput
                {
                    Level = entry.Level,
                    Message = entry.Message,
                    SecondsAgo = (int)Math.Clamp(_time.GetElapsedTime(entry.At).TotalSeconds, 0, 86400),
                })],
                taken);
        }
    }

    internal void Remove(Batch batch)
    {
        lock (_entries)
        {
            foreach (var sent in batch.Sent)
            {
                // Gone already if newer entries pushed it out meanwhile.
                _entries.Remove(sent);
            }
        }
    }

    internal sealed record Batch(IReadOnlyList<HostLogEntryInput> Entries, IReadOnlyList<Entry> Sent);

    // A class, so that removing one entry cannot remove another that looks the same.
    internal sealed class Entry(HostLogLevel level, string message, long at)
    {
        public HostLogLevel Level { get; } = level;

        public string Message { get; } = message;

        public long At { get; } = at;
    }

    /// <summary>A second line of defence: callers must not log secrets in the first place.</summary>
    private static string Clean(string message)
    {
        var clean = Secrets().Replace(message, "[removed]").Trim();
        return clean.Length <= MaxMessageLength ? clean : clean[..MaxMessageLength];
    }

    // A setup code, a bearer token, a JSON web token, and any long random-looking run.
    [GeneratedRegex(@"CLUB1:\S*|Bearer\s+\S+|eyJ[A-Za-z0-9_.-]+|[A-Za-z0-9_+/=-]{32,}", RegexOptions.IgnoreCase)]
    private static partial Regex Secrets();
}
