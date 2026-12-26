using System.Text;
using ClientShell.Core;
using ClientShell.Ipc;
using Xunit;

namespace ClientShell.Tests;

public class ProtocolTests
{
    private const string Id = "0f8fad5b-d9cb-469f-a165-70867728950e";

    [Fact]
    public void A_message_survives_encoding()
    {
        var ping = new PipeMessage { V = 1, Type = PipeProtocol.Ping, Id = Guid.Parse(Id) };

        Assert.True(MessageCodec.TryDecode(MessageCodec.Encode(ping), out var decoded, out _));
        Assert.Equal(ping, decoded);
    }

    [Theory]
    [InlineData($$"""{"v":2,"type":"ping","id":"{{Id}}"}""", PipeRefusal.WrongVersion)]
    [InlineData($$"""{"v":1,"type":"unlock","id":"{{Id}}"}""", PipeRefusal.UnknownType)]
    [InlineData($$"""{"v":1,"type":"ping","id":"{{Id}}","extra":1}""", PipeRefusal.Malformed)]
    [InlineData($$"""{"v":1,"type":"ping","type":"ping","id":"{{Id}}"}""", PipeRefusal.Malformed)]
    [InlineData($$"""{"V":1,"type":"ping","id":"{{Id}}"}""", PipeRefusal.Malformed)]
    [InlineData($$"""{"v":"1","type":"ping","id":"{{Id}}"}""", PipeRefusal.Malformed)]
    [InlineData($$"""{"v":1,"type":null,"id":"{{Id}}"}""", PipeRefusal.Malformed)]
    [InlineData($$"""{"v":1,"type":"ping","id":"{{Id}}"} {}""", PipeRefusal.Malformed)]
    [InlineData("""{"v":1,"type":"ping"}""", PipeRefusal.Malformed)]
    [InlineData("null", PipeRefusal.Malformed)]
    [InlineData("[]", PipeRefusal.Malformed)]
    [InlineData("not json", PipeRefusal.Malformed)]
    public void Refuses_what_it_does_not_know(string json, PipeRefusal expected)
    {
        Assert.False(MessageCodec.TryDecode(Encoding.UTF8.GetBytes(json), out var message, out var refusal));
        Assert.Null(message);
        Assert.Equal(expected, refusal);
    }

    [Theory]
    [InlineData(new byte[] { 0x01, 0x10, 0, 0 }, PipeRefusal.Oversized)]
    [InlineData(new byte[] { 0xff, 0xff, 0xff, 0xff }, PipeRefusal.Oversized)]
    [InlineData(new byte[] { 0, 0, 0, 0 }, PipeRefusal.Malformed)]
    [InlineData(new byte[] { 5, 0 }, PipeRefusal.Malformed)]
    [InlineData(new byte[] { 5, 0, 0, 0, 1 }, PipeRefusal.Malformed)]
    public async Task Refuses_bad_frames(byte[] bytes, PipeRefusal expected)
    {
        using var stream = new MemoryStream(bytes);

        var error = await Assert.ThrowsAsync<FrameException>(
            () => Framing.ReadAsync(stream, TestContext.Current.CancellationToken));

        Assert.Equal(expected, error.Refusal);
    }

    [Fact]
    public void Only_changes_are_reported()
    {
        var tracker = new ChangeTracker<ServiceLinkState>();

        Assert.True(tracker.Changed(ServiceLinkState.Connected));
        Assert.False(tracker.Changed(ServiceLinkState.Connected));
        Assert.True(tracker.Changed(ServiceLinkState.Unavailable));
    }
}
