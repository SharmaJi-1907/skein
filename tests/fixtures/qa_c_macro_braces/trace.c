#include "trace.h"

void Curl_failf(const char *msg)
{
    (void)msg;
}

void use_alias(void)
{
    failf("oops");
}
