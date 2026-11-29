#include "check.h"

#define EXPECT_ABORT_BEGIN if (1) {
#define VERIFY_FAILS_END }

void testEqual(void)
{
    int p0[] = {1, 2};
    CHECK_ARRAY(p0, p0, 2);
}

void testNotEqual(void)
{
    int p0[] = {1, 2};
    int p1[] = {1, 3};

    EXPECT_ABORT_BEGIN
    CHECK_ARRAY(p0, p1, 2);
    VERIFY_FAILS_END
}

void testNotEqualAgain(void)
{
    int p0[] = {1, 2};
    int p1[] = {1, 4};

    EXPECT_ABORT_BEGIN
    CHECK_ARRAY(p0, p1, 2);
    VERIFY_FAILS_END
}

void testLast(void)
{
    int p0[] = {5};
    CHECK_ARRAY(p0, p0, 1);
}
