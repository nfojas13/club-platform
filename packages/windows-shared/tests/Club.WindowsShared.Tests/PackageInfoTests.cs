using Xunit;

namespace Club.WindowsShared.Tests;

public class PackageInfoTests
{
    [Fact]
    public void Name_matches_the_assembly()
    {
        Assert.Equal(PackageInfo.Name, typeof(PackageInfo).Assembly.GetName().Name);
    }
}
