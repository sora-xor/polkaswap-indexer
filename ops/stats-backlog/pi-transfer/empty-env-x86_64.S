# Linux x86-64 service entry. execve the supplied absolute command with an
# empty environment before its dynamic loader sees any manager variables.
# Rebuild the single-segment static PIE with GNU binutils:
#   as --64 -o entry.o empty-env-x86_64.S
#   objcopy -j .text -O binary entry.o empty-env-x86_64
#   chmod 755 empty-env-x86_64
.text
header:
    .byte 0x7f, 'E', 'L', 'F', 2, 1, 1, 0
    .zero 8
    .short 3, 62                         # ET_DYN, EM_X86_64
    .long 1
    .quad entry-header, phdr-header, 0
    .long 0
    .short 64, 56, 2, 0, 0, 0
phdr:
    .long 1, 5                           # PT_LOAD, read + execute
    .quad 0, 0, 0, end-header, end-header, 4096
    .long 0x6474e551, 6                  # PT_GNU_STACK, read + write
    .quad 0, 0, 0, 0, 0, 16
entry:
    mov 16(%rsp), %rdi                   # argv[1] (NULL also fails closed)
    lea 16(%rsp), %rsi                   # &argv[1]
    pushq $0
    mov %rsp, %rdx                       # envp = {NULL}
    mov $59, %eax                        # execve
    syscall
    mov $127, %edi                       # exec failed
    mov $60, %eax                        # exit
    syscall
end:
