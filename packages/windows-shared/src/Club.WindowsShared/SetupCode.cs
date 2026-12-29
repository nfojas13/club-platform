using System.Buffers.Text;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Club.Contracts;

namespace Club.WindowsShared;

/// <summary>
/// What the image holds (ADR 0023, 0027): <c>CLUB1:&lt;server name&gt;[:&lt;port&gt;]:&lt;key&gt;</c>. The key is
/// secret, so nothing here puts it into a message or a string form.
/// </summary>
public sealed partial class SetupCode
{
    public const int DefaultPort = 443;

    private readonly byte[] _keyHash;

    private SetupCode(string serverName, int port, string key, byte[] keyBytes)
    {
        ServerName = serverName;
        Port = port;
        Key = key;
        _keyHash = SHA256.HashData(keyBytes);
        KeyId = Convert.ToHexStringLower(SHA256.HashData(_keyHash))[..16];
    }

    /// <summary>The name the server's certificate must be valid for.</summary>
    public string ServerName { get; }

    public int Port { get; }

    /// <summary>The first 16 hex digits of the hash of the key's hash. Not secret.</summary>
    public string KeyId { get; }

    /// <summary>Only ever sent to a server that passed both checks.</summary>
    internal string Key { get; }

    /// <exception cref="ArgumentException">Not a setup code. The message does not repeat it.</exception>
    public static SetupCode Parse(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        var match = Form().Match(text);
        var port = DefaultPort;
        if (match.Success
            && (!match.Groups["port"].Success
                || (int.TryParse(match.Groups["port"].Value, NumberStyles.None, CultureInfo.InvariantCulture, out port)
                    && port is >= 1 and <= 65535))
            && Base64Url.IsValid(match.Groups["key"].Value, out var length)
            && length == 32)
        {
            var key = match.Groups["key"].Value;
            return new SetupCode(match.Groups["name"].Value, port, key, Base64Url.DecodeFromChars(key));
        }
        throw new ArgumentException("This is not a setup code.", nameof(text));
    }

    /// <summary>What a server that knows the key answers to <paramref name="nonce"/>.</summary>
    public string ProofFor(string nonce) => Base64Url.EncodeToString(HMACSHA256.HashData(
        _keyHash, Encoding.UTF8.GetBytes($"{DeviceProtocol.ProofContext}\n{nonce}\n{KeyId}")));

    public bool IsProof(string nonce, string proof) => CryptographicOperations.FixedTimeEquals(
        Encoding.UTF8.GetBytes(ProofFor(nonce)), Encoding.UTF8.GetBytes(proof));

    public static string NewNonce() => Base64Url.EncodeToString(RandomNumberGenerator.GetBytes(24));

    public override string ToString() => $"SetupCode {ServerName}:{Port} {KeyId}";

    [GeneratedRegex(@"\ACLUB1:(?<name>[a-z0-9.-]{1,253})(:(?<port>[0-9]{1,5}))?:(?<key>[A-Za-z0-9_-]{43})\z")]
    private static partial Regex Form();
}
