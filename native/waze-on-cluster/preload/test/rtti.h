// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* C++ RTTI for the C test programs (cinemo.c, guide.c), laid out as g++
 * and libstdc++ lay it out: a typeinfo's first word libstdc++'s typeinfo
 * class (its vtable's slot 0), then the class's mangled name; a class with
 * one base adds that base's typeinfo, one with several a flags word, their
 * count and per base its typeinfo and its offset << 8 | flags (2 public).
 * Link with -lstdc++. */
#ifndef WOC_TEST_RTTI_H
#define WOC_TEST_RTTI_H

extern void *_ZTVN10__cxxabiv117__class_type_infoE[];
extern void *_ZTVN10__cxxabiv120__si_class_type_infoE[];
extern void *_ZTVN10__cxxabiv121__vmi_class_type_infoE[];

#define TI_CLASS ((const void *)&_ZTVN10__cxxabiv117__class_type_infoE[2])
#define TI_SI ((const void *)&_ZTVN10__cxxabiv120__si_class_type_infoE[2])
#define TI_VMI ((const void *)&_ZTVN10__cxxabiv121__vmi_class_type_infoE[2])

struct ti_class { const void *vt; const char *name; };
struct ti_si { const void *vt; const char *name; const void *base; };
struct ti_vmi2 { const void *vt; const char *name; unsigned flags, count; struct { const void *ti; long offset_flags; } base[2]; };

#endif
