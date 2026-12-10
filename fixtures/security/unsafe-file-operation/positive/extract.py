import tarfile

def unpack(archive):
    tar = tarfile.open(archive)
    tar.extractall("/tmp/x")
