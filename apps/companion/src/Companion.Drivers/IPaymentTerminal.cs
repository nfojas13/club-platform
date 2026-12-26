using System.Text.RegularExpressions;

namespace Companion.Drivers;

/// <summary>An amount in the currency's minor units (centavos), with its ISO 4217 code.</summary>
public sealed record Money
{
    public Money(long minorUnits, string currency)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(minorUnits);
        ArgumentNullException.ThrowIfNull(currency);
        if (currency.Length != 3 || !currency.All(char.IsAsciiLetterUpper))
        {
            throw new ArgumentException("The currency must be a three letter code such as PHP.", nameof(currency));
        }
        MinorUnits = minorUnits;
        Currency = currency;
    }

    public long MinorUnits { get; }

    public string Currency { get; }
}

/// <summary>A request to take a card or wallet payment on the terminal. It holds no card data.</summary>
public sealed partial record TerminalCharge
{
    /// <param name="reference">
    /// The server's payment intent ID, the same on every retry of one payment: this is what stops a
    /// second charge. A new one is allowed only after <see cref="TerminalOutcome.Declined"/> or
    /// <see cref="TerminalOutcome.Cancelled"/>, never after <see cref="TerminalOutcome.Unknown"/>.
    /// 1 to 64 letters, digits, '-' or '_'.
    /// </param>
    /// <param name="amount">The amount the server asked for.</param>
    public TerminalCharge(string reference, Money amount)
    {
        CheckReference(reference);
        ArgumentNullException.ThrowIfNull(amount);
        Reference = reference;
        Amount = amount;
    }

    public string Reference { get; }

    public Money Amount { get; }

    /// <summary>Leaves the details out, so that they do not reach a log by accident.</summary>
    public override string ToString() => nameof(TerminalCharge);

    /// <exception cref="ArgumentException">The reference is not usable.</exception>
    public static void CheckReference(string reference)
    {
        ArgumentNullException.ThrowIfNull(reference);
        if (!ReferencePattern().IsMatch(reference))
        {
            throw new ArgumentException("The reference must be 1 to 64 letters, digits, '-' or '_'.", nameof(reference));
        }
    }

    [GeneratedRegex(@"\A[A-Za-z0-9_-]{1,64}\z")]
    private static partial Regex ReferencePattern();
}

/// <summary>
/// What the terminal says. None of these means "paid": only the server decides that, after its own
/// checks.
/// </summary>
public enum TerminalOutcome
{
    /// <summary>
    /// No answer, for example a timeout, or any failure after the request was sent. The customer may have
    /// been charged. Query; never use a new reference.
    /// </summary>
    Unknown,
    Approved,
    Declined,
    Cancelled,

    /// <summary>The request never reached the terminal, so nothing was charged.</summary>
    NotSent,

    /// <summary>
    /// Only from a query. Allowed only if the adapter stores each reference before sending it, and so can
    /// prove that nothing was sent for this one and nothing will be. Otherwise the answer is Unknown.
    /// </summary>
    NotFound,
}

/// <summary>
/// An adapter for a local payment provider's terminal. An implementation must keep to this: one
/// reference is charged at most once, also after the Companion restarts. After a request is sent, every
/// failure is answered with <see cref="TerminalOutcome.Unknown"/> and nothing is thrown.
/// </summary>
public interface IPaymentTerminal : IPosDevice
{
    /// <summary>
    /// Charges once per reference; a retry returns what is known about the first attempt. Cancelling
    /// before the request is sent throws; after that the answer is <see cref="TerminalOutcome.Unknown"/>.
    /// <see cref="TerminalOutcome.NotSent"/> may be retried with the same reference.
    /// </summary>
    /// <exception cref="InvalidOperationException">The reference was already used with another amount.</exception>
    Task<TerminalOutcome> ChargeAsync(TerminalCharge charge, CancellationToken cancellationToken = default);

    /// <summary>Asks about an earlier charge. Never charges.</summary>
    Task<TerminalOutcome> QueryAsync(string reference, CancellationToken cancellationToken = default);
}
