#ifndef API_H
#define API_H

#ifdef __cplusplus
extern "C"
{
#endif

/* everything below sits inside tree-sitter's linkage_specification, yet is compiled in C too */
int api(int x);
#define API_CALL(x) api(x)

#ifdef __cplusplus
}
#endif

#endif
