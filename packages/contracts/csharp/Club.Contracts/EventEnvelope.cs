using System.Text.Json;
using System.Text.Json.Serialization;

namespace Club.Contracts;

public partial class EventEnvelope
{
    /// <summary>
    /// False for a type that a newer server added, and for data that is not an object. Ignore those
    /// events; for the rest, read <see cref="Data"/> as the class that belongs to <see cref="Type"/>.
    /// </summary>
    [JsonIgnore]
    public bool IsKnown =>
        V == 1 && EventTypes.All.Contains(Type) && Data.ValueKind == JsonValueKind.Object;
}
