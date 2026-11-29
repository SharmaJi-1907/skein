/* A block-scope prototype declares a function; it is not a local function-pointer variable. */
void caller(void)
{
    int helper(int);
    helper(1);
}

int helper(int x)
{
    return x;
}
