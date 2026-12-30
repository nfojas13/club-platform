using System.Globalization;
using System.Security.Cryptography;

namespace ClientShell.Core;

/// <summary>
/// The salted slow hash of the recovery code (ADR 0026), the only form of the code that is in the
/// image. Written as <c>PBKDF2-SHA256$iterations$salt$hash</c> with salt and hash in base64.
/// </summary>
public sealed class RecoveryCodeHash
{
    /// <summary>Letters and digits without I, L, O and U, which are read as something else.</summary>
    public const string Alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

    public const int CodeLength = 20;

    private const string Scheme = "PBKDF2-SHA256";
    private const int Iterations = 600_000;
    private const int LeastIterations = 100_000;
    private const int MostIterations = 5_000_000;
    private const int SaltBytes = 16;
    private const int HashBytes = 32;

    private readonly int _iterations;
    private readonly byte[] _salt;
    private readonly byte[] _hash;

    private RecoveryCodeHash(int iterations, byte[] salt, byte[] hash)
    {
        _iterations = iterations;
        _salt = salt;
        _hash = hash;
    }

    /// <summary>A new random code, in groups of five.</summary>
    public static string NewCode() => string.Join(
        '-', RandomNumberGenerator.GetString(Alphabet, CodeLength).Chunk(5).Select(group => new string(group)));

    /// <summary>The line to put into the image for that code.</summary>
    /// <exception cref="ArgumentException">It is not a recovery code.</exception>
    public static string Create(string code)
    {
        var normal = Normalize(code) ?? throw new ArgumentException("Not a recovery code.", nameof(code));
        var salt = RandomNumberGenerator.GetBytes(SaltBytes);
        return string.Join(
            '$',
            Scheme,
            Iterations.ToString(CultureInfo.InvariantCulture),
            Convert.ToBase64String(salt),
            Convert.ToBase64String(Derive(normal, salt, Iterations)));
    }

    /// <exception cref="ArgumentException">The text is not such a line.</exception>
    public static RecoveryCodeHash Parse(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        var salt = new byte[SaltBytes];
        var hash = new byte[HashBytes];
        // The text is not repeated in the message: it goes to the log.
        return text.Trim().Split('$') is [Scheme, var count, var saltText, var hashText]
            && int.TryParse(count, NumberStyles.None, CultureInfo.InvariantCulture, out var iterations)
            && iterations is >= LeastIterations and <= MostIterations
            && Convert.TryFromBase64String(saltText, salt, out var saltLength) && saltLength == SaltBytes
            && Convert.TryFromBase64String(hashText, hash, out var hashLength) && hashLength == HashBytes
                ? new RecoveryCodeHash(iterations, salt, hash)
                : throw new ArgumentException("This is not a recovery code hash.", nameof(text));
    }

    /// <summary>Whether it is written like a recovery code, right or wrong.</summary>
    public static bool IsCodeShaped(string text) => Normalize(text) is not null;

    /// <summary>Takes as long for a wrong code as for the right one.</summary>
    public bool Matches(string code) =>
        Normalize(code) is { } normal
        && CryptographicOperations.FixedTimeEquals(Derive(normal, _salt, _iterations), _hash);

    public override string ToString() => nameof(RecoveryCodeHash);

    // As typed: either case, with or without the hyphens, and the look-alikes read as meant.
    private static string? Normalize(string code)
    {
        var normal = new string([.. code
            .Where(c => c != '-' && !char.IsWhiteSpace(c))
            .Select(c => char.ToUpperInvariant(c) switch
            {
                'O' => '0',
                'I' or 'L' => '1',
                var other => other,
            })]);
        return normal.Length == CodeLength && normal.All(Alphabet.Contains) ? normal : null;
    }

    private static byte[] Derive(string normal, byte[] salt, int iterations) =>
        Rfc2898DeriveBytes.Pbkdf2(normal, salt, iterations, HashAlgorithmName.SHA256, HashBytes);
}

public enum RecoveryResult
{
    Accepted,
    Wrong,

    /// <summary>Too many wrong tries: nothing is checked for a while.</summary>
    Wait,

    /// <summary>The image holds no recovery code.</summary>
    NotSet,
}

/// <summary>
/// Checks the recovery code typed at this PC, with no server. Five wrong tries, then a wait. The count
/// is in memory and time is monotonic. Thread safe.
/// </summary>
public sealed class RecoveryCodeCheck(RecoveryCodeHash? stored, TimeProvider time)
{
    public const int Tries = 5;

    public static readonly TimeSpan WaitTime = TimeSpan.FromMinutes(5);

    private readonly Lock _gate = new();
    private int _wrong;
    private long _lastWrong;

    public RecoveryResult Check(string code)
    {
        ArgumentNullException.ThrowIfNull(code);
        lock (_gate)
        {
            if (stored is null)
            {
                return RecoveryResult.NotSet;
            }
            if (_wrong >= Tries)
            {
                if (time.GetElapsedTime(_lastWrong) < WaitTime)
                {
                    return RecoveryResult.Wait;
                }
                _wrong = 0;
            }
            if (stored.Matches(code))
            {
                _wrong = 0;
                return RecoveryResult.Accepted;
            }
            _wrong++;
            _lastWrong = time.GetTimestamp();
            return RecoveryResult.Wrong;
        }
    }
}
