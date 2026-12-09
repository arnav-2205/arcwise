import subprocess

def listing(path):
    subprocess.run(["ls", "-l", path], check=True)
    subprocess.run("ls -l", shell=True, check=True)
