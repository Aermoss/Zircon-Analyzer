.text
.global Boot
.extern Kernel

Boot: ; first code
    li t0, 0x2A
    csrw vector, t0
    adii sp, sp, -16
    lw ra, 4(sp)
    lui a0, hi(Message)
    amoadd.w.aq a2, a1, (a0)
    bne t0, zero, Boot
    bl Kernel

.data
Message:
    .string "ready\n"
    .word Message + 4, 'A', $
