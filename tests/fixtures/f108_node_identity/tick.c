int g_reset = 0;
int g_inc = 0;
int g_add = 0;

void reset_only(void) {
    g_reset = 0;
}

void increment(void) {
    g_inc++;
}

void add_two(void) {
    g_add += 2;
}
