using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Xunit;

namespace Club.Contracts.Tests;

public class ContractJsonTests
{
    private static readonly string Example =
        File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "examples", "session.updated.json"));

    private static T Read<T>(string json) =>
        JsonSerializer.Deserialize<T>(json, ContractJson.Options)!;

    private static string Write<T>(T value) => JsonSerializer.Serialize(value, ContractJson.Options);

    private static void AssertSameJson(string expected, string actual) =>
        Assert.True(JsonNode.DeepEquals(JsonNode.Parse(expected), JsonNode.Parse(actual)), actual);

    [Fact]
    public void Example_event_round_trips()
    {
        var envelope = Read<EventEnvelope>(Example);
        Assert.True(envelope.IsKnown);
        Assert.Equal(EventTypes.SessionUpdated, envelope.Type);
        Assert.Equal(new DateTimeOffset(2026, 12, 20, 6, 0, 0, TimeSpan.Zero), envelope.OccurredAt);

        var data = envelope.Data.Deserialize<SessionUpdatedData>(ContractJson.Options)!;
        Assert.Equal(7, data.Version);

        AssertSameJson(Example, Write(envelope));
        AssertSameJson(JsonNode.Parse(Example)!["data"]!.ToJsonString(), Write(data));
    }

    [Theory]
    [InlineData("type", "\"session.teleported\"")]
    [InlineData("v", "2")]
    [InlineData("data", "null")]
    [InlineData("data", "5")]
    [InlineData("data", "[]")]
    public void Unknown_type_or_unusable_data_is_readable_but_not_known(string field, string value)
    {
        var json = JsonNode.Parse(Example)!;
        json[field] = JsonNode.Parse(value);

        Assert.False(Read<EventEnvelope>(json.ToJsonString()).IsKnown);
    }

    [Fact]
    public void Added_fields_are_accepted_and_dropped()
    {
        var json = JsonNode.Parse(Example)!;
        json["addedLater"] = JsonNode.Parse("{\"a\":[1,null]}");
        json["data"]!["addedLater"] = true;

        var envelope = Read<EventEnvelope>(json.ToJsonString());

        var data = envelope.Data.Deserialize<SessionUpdatedData>(ContractJson.Options)!;

        Assert.DoesNotContain("addedLater", Write(data));
        Assert.Null(JsonNode.Parse(Write(envelope))!["addedLater"]);
    }

    [Fact]
    public void Optional_field_is_left_out_instead_of_null()
    {
        var json = JsonNode.Parse(Example)!.AsObject();
        json.Remove("branchId");

        AssertSameJson(json.ToJsonString(), Write(Read<EventEnvelope>(json.ToJsonString())));
    }

    [Theory]
    [InlineData("id")]
    [InlineData("type")]
    [InlineData("v")]
    [InlineData("occurredAt")]
    [InlineData("data")]
    public void Incomplete_envelope_is_refused(string field)
    {
        var json = JsonNode.Parse(Example)!.AsObject();
        json.Remove(field);

        Assert.Throws<JsonException>(() => Read<EventEnvelope>(json.ToJsonString()));
    }

    [Theory]
    [InlineData(9007199254740991)]
    [InlineData(-9007199254740991)]
    public void Money_amount_is_exact(long amount)
    {
        var json = $$"""{"amountMinor":{{amount}},"currency":"PHP"}""";
        var money = Read<Money>(json);

        Assert.Equal(amount, money.AmountMinor);
        Assert.Equal(json, Write(money));
    }

    [Theory]
    [InlineData("""{"amountMinor":50.5,"currency":"PHP"}""")]
    [InlineData("""{"amountMinor":"5000","currency":"PHP"}""")]
    [InlineData("""{"currency":"PHP"}""")]
    [InlineData("""{"amountMinor":5000}""")]
    [InlineData("""{"amountMinor":5000,"currency":null}""")]
    public void Invalid_money_is_refused(string json)
    {
        Assert.Throws<JsonException>(() => Read<Money>(json));
    }

    [Theory]
    [InlineData("\"2026-12-20T06:00:00\"")]
    [InlineData("\"2026-12-20T14:00:00+08:00\"")]
    [InlineData("\"yesterday Z\"")]
    [InlineData("1766210400")]
    [InlineData("null")]
    public void Time_that_is_not_utc_is_refused(string json)
    {
        Assert.Throws<JsonException>(() => Read<DateTimeOffset>(json));
    }

    [Fact]
    public void Time_is_written_in_utc_with_microseconds()
    {
        var manila = new DateTimeOffset(2026, 12, 20, 14, 0, 0, TimeSpan.FromHours(8)).AddTicks(1234567);

        Assert.Equal("\"2026-12-20T06:00:00.123456Z\"", Write(manila));
    }

    [Fact]
    public void Enum_uses_the_contract_name()
    {
        Assert.Equal("{\"status\":\"ok\"}", Write(Read<HealthStatus>("{\"status\":\"ok\"}")));
        Assert.Throws<JsonException>(() => Read<HealthStatus>("{\"status\":99}"));
    }

    // Shaped as NSwag writes an array of enums. P1-05 adds the real permission keys.
    private enum PermissionKey
    {
        [JsonStringEnumMemberName("operators.view")] Operators_view,
        [JsonStringEnumMemberName("sales.on_account")] Sales_on_account,
    }

    [Fact]
    public void List_of_enums_with_dots_round_trips()
    {
        const string Json = "[\"operators.view\",\"sales.on_account\"]";
        var keys = Read<ICollection<PermissionKey>>(Json);

        Assert.Equal([PermissionKey.Operators_view, PermissionKey.Sales_on_account], keys);
        Assert.Equal(Json, Write(keys));
        Assert.Throws<JsonException>(() => Read<ICollection<PermissionKey>>("[1]"));
    }

    [Fact]
    public void Problem_with_an_unknown_code_is_readable()
    {
        var problem = Read<Problem>("""{"status":409,"title":"Conflict","code":"added_later"}""");

        Assert.Equal("added_later", problem.Code);
        Assert.Null(problem.Errors);
    }
}
