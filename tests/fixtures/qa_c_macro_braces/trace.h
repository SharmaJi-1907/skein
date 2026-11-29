#ifndef TRACE_H
#define TRACE_H
void Curl_failf(const char *msg);
#define failf Curl_failf
#define LIMIT 10

#define STATIC static
#define portFORCE_INLINE inline
#endif
