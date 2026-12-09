import tarfile

def unpack(archive, dest):
    tar = tarfile.open(archive)
    tar.extractall(dest, filter="data")
