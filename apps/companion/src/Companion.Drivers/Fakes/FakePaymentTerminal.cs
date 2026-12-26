namespace Companion.Drivers.Fakes;

/// <summary>
/// A terminal with no hardware and no money. It remembers references only while the program runs.
/// <see cref="FakeDevice.Fault"/> set to NotConnected means nothing is sent; Failed or Unknown means
/// the charge is sent and no answer comes back. <see cref="NextOutcome"/> set to NotSent also means
/// nothing is sent.
/// </summary>
public sealed class FakePaymentTerminal : FakeDevice, IPaymentTerminal
{
    private readonly Lock _lock = new();
    private readonly Dictionary<string, (Money Amount, TerminalOutcome Outcome)> _charges = new(StringComparer.Ordinal);

    /// <summary>What the next new charge ends with.</summary>
    public TerminalOutcome NextOutcome { get; set; } = TerminalOutcome.Approved;

    /// <summary>When set, a new charge waits for this after it is sent, like a customer at the terminal.</summary>
    public Task? Hold { get; set; }

    /// <summary>How many charges were sent to the terminal.</summary>
    public int ChargesSent
    {
        get
        {
            lock (_lock)
            {
                return _charges.Count;
            }
        }
    }

    /// <summary>Sets what really happened to a charge, as learned later from the terminal.</summary>
    public void Settle(string reference, TerminalOutcome outcome)
    {
        if (outcome is TerminalOutcome.NotSent or TerminalOutcome.NotFound)
        {
            throw new ArgumentException("A charge that was sent cannot end as not sent.", nameof(outcome));
        }
        lock (_lock)
        {
            _charges[reference] = (_charges[reference].Amount, outcome);
        }
    }

    public async Task<TerminalOutcome> ChargeAsync(TerminalCharge charge, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(charge);
        cancellationToken.ThrowIfCancellationRequested();
        TerminalOutcome outcome;
        lock (_lock)
        {
            // Looked up first: a charge already sent stays known even if the terminal is unplugged now.
            if (_charges.TryGetValue(charge.Reference, out var earlier))
            {
                return earlier.Amount == charge.Amount
                    ? earlier.Outcome
                    : throw new InvalidOperationException("The reference was already used with another amount.");
            }
            var fault = Fault;
            if (fault == DeviceResult.NotConnected)
            {
                return TerminalOutcome.NotSent;
            }
            outcome = fault is DeviceResult.Failed or DeviceResult.Unknown ? TerminalOutcome.Unknown : NextOutcome;
            if (outcome == TerminalOutcome.NotSent)
            {
                // Not remembered, so that a retry sends it.
                return outcome;
            }
            _charges[charge.Reference] = (charge.Amount, Hold is null ? outcome : TerminalOutcome.Unknown);
        }

        if (Hold is { } hold)
        {
            try
            {
                await hold.WaitAsync(cancellationToken).ConfigureAwait(false);
            }
#pragma warning disable CA1031 // The charge is sent: no failure from here on may throw.
            catch (Exception)
            {
                return TerminalOutcome.Unknown;
            }
#pragma warning restore CA1031
            Settle(charge.Reference, outcome);
        }
        return outcome;
    }

    public Task<TerminalOutcome> QueryAsync(string reference, CancellationToken cancellationToken = default)
    {
        TerminalCharge.CheckReference(reference);
        cancellationToken.ThrowIfCancellationRequested();
        if (Fault is { } fault && fault != DeviceResult.Ok)
        {
            return Task.FromResult(TerminalOutcome.Unknown);
        }
        lock (_lock)
        {
            return Task.FromResult(
                _charges.TryGetValue(reference, out var charge) ? charge.Outcome : TerminalOutcome.NotFound);
        }
    }
}
