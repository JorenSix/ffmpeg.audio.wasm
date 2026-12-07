# Used as an extra makefile next to FFmpeg's own: `make -f Makefile -f print.mk print-OBJS-ffmpeg`
print-%:
	@echo $($*)
