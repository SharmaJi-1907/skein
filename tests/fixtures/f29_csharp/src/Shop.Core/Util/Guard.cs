namespace Shop.Core.Util;

public static class Guard
{
    public static void NotNull(object value, string name)
    {
        if (value == null) throw new ArgumentNullException(name);
    }
}
