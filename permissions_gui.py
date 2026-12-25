"""One local, default-No Windows dialog; no sockets and no saved choices."""
import sys
import tkinter as tk
from tkinter import ttk

def main():
    if len(sys.argv) != 2 or len(sys.argv[1]) > 1200:
        return 1
    allowed = False
    root = tk.Tk()
    root.title('Wi-Fi Optimizer')
    root.attributes('-topmost', True)
    def accept():
        nonlocal allowed
        allowed = True
        root.destroy()
    ttk.Label(root, text=sys.argv[1], wraplength=420, padding=18).pack()
    row = ttk.Frame(root, padding=9); row.pack()
    no = ttk.Button(row, text='Нет / No', command=root.destroy)
    no.pack(side='left', padx=8)
    yes = ttk.Button(row, text='Да / Yes', command=accept); yes.pack(side='left', padx=8)
    no.focus_set()
    root.bind('<Escape>', lambda event: root.destroy())
    root.after(30000, root.destroy)
    root.mainloop()
    return 0 if allowed else 1

if __name__ == '__main__':
    sys.exit(main())
